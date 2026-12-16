// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint32, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {VeilConfig} from "./VeilConfig.sol";
import {VeilToken} from "./VeilToken.sol";

/// @title SealedAuction
/// @notice Sealed-bid (first-price) auctions over confidential cVEIL bids,
///         computed entirely under FHE with the Zama Protocol.
///
/// How privacy is preserved:
///  - Bids arrive as FHE ciphertexts (externalEuint64 + input proof). No
///    plaintext bid ever touches the chain.
///  - The contract tracks an encrypted highest bid and an encrypted winner
///    index using FHE.gt + FHE.select. Comparisons happen on ciphertexts;
///    observers learn only that *a* bid was placed, never its size or
///    whether it is currently winning.
///  - Bids are escrowed in cVEIL through the token's operator mechanism.
///    The escrowed amount is the *effective* bid: if a bidder's encrypted
///    balance cannot cover the bid, the token moves only what is available
///    (possibly zero) and that moved amount becomes the bid. Solvency is
///    therefore enforced without revealing balances.
///  - Ties keep the earlier bidder (strict FHE.gt), so equal bids never
///    displace an incumbent.
///  - After the deadline, `close` marks exactly three handles publicly
///    decryptable: the winning bid, the winner index, and the reserve.
///    Every losing bid handle stays encrypted forever.
///  - `settle` verifies the KMS decryption proof on-chain
///    (FHE.checkSignatures) before paying the seller the encrypted winning
///    amount and refunding every losing escrow — all amounts move as
///    ciphertexts.
contract SealedAuction {
    uint32 public constant MAX_BIDDERS = 64;

    enum State {
        Open,
        Closed,
        Settled,
        Cancelled
    }

    struct Auction {
        address seller;
        string itemLabel;
        uint64 endTime;
        State state;
        euint64 reservePrice;
        euint64 highestBid;
        euint32 winnerIndex; // 1-based index into `bidders`; 0 = no bids
        address[] bidders;
        mapping(address => euint64) escrowOf; // bidder => escrowed (effective) bid
        mapping(address => bool) hasBid;
        uint64 clearWinningBid;
        address clearWinner;
        bool reserveMet;
    }

    VeilToken public immutable token;
    Auction[] private _auctions;

    event AuctionCreated(uint256 indexed auctionId, address indexed seller, string itemLabel, uint64 endTime);
    event BidPlaced(uint256 indexed auctionId, address indexed bidder, uint32 bidCount);
    event AuctionClosed(uint256 indexed auctionId, uint32 bidCount);
    event AuctionSettled(uint256 indexed auctionId, address indexed winner, uint64 winningBid, bool reserveMet);
    event AuctionCancelled(uint256 indexed auctionId);

    error AuctionNotOpen(uint256 auctionId);
    error AuctionNotClosed(uint256 auctionId);
    error BiddingEnded(uint256 auctionId);
    error BiddingStillOpen(uint256 auctionId);
    error TooManyBidders(uint256 auctionId);
    error SellerCannotBid(uint256 auctionId);
    error NotSeller(uint256 auctionId);
    error HasBids(uint256 auctionId);
    error InvalidDuration();

    constructor(VeilToken token_) {
        VeilConfig.setCoprocessor();
        token = token_;
    }

    // ------------------------------------------------------------------
    // Creation
    // ------------------------------------------------------------------

    /// @notice Creates a sealed-bid auction with an encrypted reserve price.
    /// @param itemLabel Public label of the item (amounts stay private).
    /// @param durationSeconds Bidding window length.
    /// @param encReserve FHE-encrypted reserve price.
    /// @param inputProof Zama input proof for `encReserve`.
    function createAuction(
        string calldata itemLabel,
        uint64 durationSeconds,
        externalEuint64 encReserve,
        bytes calldata inputProof
    ) external returns (uint256 auctionId) {
        if (durationSeconds == 0) revert InvalidDuration();

        auctionId = _auctions.length;
        Auction storage a = _auctions.push();
        a.seller = msg.sender;
        a.itemLabel = itemLabel;
        a.endTime = uint64(block.timestamp) + durationSeconds;
        a.state = State.Open;
        a.reservePrice = FHE.fromExternal(encReserve, inputProof);
        a.highestBid = FHE.asEuint64(0);
        a.winnerIndex = FHE.asEuint32(0);

        FHE.allowThis(a.reservePrice);
        FHE.allowThis(a.highestBid);
        FHE.allowThis(a.winnerIndex);

        emit AuctionCreated(auctionId, msg.sender, itemLabel, a.endTime);
    }

    // ------------------------------------------------------------------
    // Bidding
    // ------------------------------------------------------------------

    /// @notice Places (or raises) a sealed bid.
    /// @dev Requires the bidder to have set this contract as a cVEIL
    ///      operator first (VeilToken.setOperator). Bids are cumulative:
    ///      each call escrows an additional encrypted amount and the
    ///      bidder's ranking bid is their total escrow. This makes raises
    ///      monotone (a standing bid can never shrink), keeps ties with
    ///      the earlier bidder, and needs no refund until settlement.
    function placeBid(uint256 auctionId, externalEuint64 encBid, bytes calldata inputProof) external {
        Auction storage a = _auctions[auctionId];
        if (a.state != State.Open) revert AuctionNotOpen(auctionId);
        if (block.timestamp >= a.endTime) revert BiddingEnded(auctionId);
        if (msg.sender == a.seller) revert SellerCannotBid(auctionId);

        euint64 bid = FHE.fromExternal(encBid, inputProof);

        uint32 bidderIdx;
        if (!a.hasBid[msg.sender]) {
            if (a.bidders.length >= MAX_BIDDERS) revert TooManyBidders(auctionId);
            a.bidders.push(msg.sender);
            a.hasBid[msg.sender] = true;
            a.escrowOf[msg.sender] = FHE.asEuint64(0);
            FHE.allowThis(a.escrowOf[msg.sender]);
            bidderIdx = uint32(a.bidders.length); // 1-based
        } else {
            bidderIdx = _indexOf(a, msg.sender);
        }

        // Escrow the additional amount. The token moves min(bid, balance)
        // under FHE; the moved amount is what actually backs the bid, so
        // solvency is enforced without revealing any balance.
        FHE.allowTransient(bid, address(token));
        euint64 escrowed = token.confidentialTransferFromEuint(msg.sender, address(this), bid);
        euint64 rankingBid = FHE.add(a.escrowOf[msg.sender], escrowed);
        a.escrowOf[msg.sender] = rankingBid;
        FHE.allowThis(rankingBid);

        // Rank under encryption. Strict > keeps the earlier bidder on
        // ties. Because ranking bids only grow, an incumbent who tops up
        // always exceeds the standing highest (their own previous total),
        // while a challenger must strictly beat it.
        ebool wins = FHE.gt(rankingBid, a.highestBid);
        a.highestBid = FHE.select(wins, rankingBid, a.highestBid);
        a.winnerIndex = FHE.select(wins, FHE.asEuint32(bidderIdx), a.winnerIndex);

        FHE.allowThis(a.highestBid);
        FHE.allowThis(a.winnerIndex);

        emit BidPlaced(auctionId, msg.sender, uint32(a.bidders.length));
    }

    function _indexOf(Auction storage a, address bidder) internal view returns (uint32) {
        for (uint32 i = 0; i < a.bidders.length; i++) {
            if (a.bidders[i] == bidder) return i + 1;
        }
        return 0;
    }

    // ------------------------------------------------------------------
    // Close & settle
    // ------------------------------------------------------------------

    /// @notice Closes bidding after the deadline and marks only the winning
    ///         bid, winner index, and reserve price publicly decryptable.
    ///         Losing bids remain encrypted forever.
    function close(uint256 auctionId) external {
        Auction storage a = _auctions[auctionId];
        if (a.state != State.Open) revert AuctionNotOpen(auctionId);
        if (block.timestamp < a.endTime) revert BiddingStillOpen(auctionId);

        a.state = State.Closed;
        FHE.makePubliclyDecryptable(a.highestBid);
        FHE.makePubliclyDecryptable(a.winnerIndex);
        FHE.makePubliclyDecryptable(a.reservePrice);

        emit AuctionClosed(auctionId, uint32(a.bidders.length));
    }

    /// @notice Settles a closed auction with the KMS decryption proof.
    /// @param clearWinningBid Publicly decrypted winning bid.
    /// @param clearWinnerIndex Publicly decrypted 1-based winner index.
    /// @param clearReserve Publicly decrypted reserve price.
    /// @param decryptionProof KMS signatures over the three clear values.
    function settle(
        uint256 auctionId,
        uint64 clearWinningBid,
        uint32 clearWinnerIndex,
        uint64 clearReserve,
        bytes calldata decryptionProof
    ) external {
        Auction storage a = _auctions[auctionId];
        if (a.state != State.Closed) revert AuctionNotClosed(auctionId);

        bytes32[] memory handles = new bytes32[](3);
        handles[0] = euint64.unwrap(a.highestBid);
        handles[1] = euint32.unwrap(a.winnerIndex);
        handles[2] = euint64.unwrap(a.reservePrice);
        bytes memory cleartexts = abi.encode(clearWinningBid, clearWinnerIndex, clearReserve);
        FHE.checkSignatures(handles, cleartexts, decryptionProof);

        a.state = State.Settled;
        a.clearWinningBid = clearWinningBid;
        a.reserveMet = clearWinnerIndex != 0 && clearWinningBid >= clearReserve;

        address winner = address(0);
        if (a.reserveMet) {
            winner = a.bidders[clearWinnerIndex - 1];
            a.clearWinner = winner;
            // Pay the seller the encrypted winning amount from escrow.
            FHE.allowTransient(a.highestBid, address(token));
            token.confidentialTransferEuint(a.seller, a.highestBid);
        }

        // Refund every escrow that was not paid out: all bidders when the
        // reserve was not met, otherwise every loser. The winner's escrow
        // equals the winning bid and was just paid to the seller.
        for (uint256 i = 0; i < a.bidders.length; i++) {
            address bidder = a.bidders[i];
            if (a.reserveMet && bidder == winner) continue;
            FHE.allowTransient(a.escrowOf[bidder], address(token));
            token.confidentialTransferEuint(bidder, a.escrowOf[bidder]);
        }

        emit AuctionSettled(auctionId, winner, clearWinningBid, a.reserveMet);
    }

    /// @notice Seller may cancel before any bid is placed.
    function cancel(uint256 auctionId) external {
        Auction storage a = _auctions[auctionId];
        if (msg.sender != a.seller) revert NotSeller(auctionId);
        if (a.state != State.Open) revert AuctionNotOpen(auctionId);
        if (a.bidders.length != 0) revert HasBids(auctionId);
        a.state = State.Cancelled;
        emit AuctionCancelled(auctionId);
    }

    // ------------------------------------------------------------------
    // Views (public metadata only — amounts are handles)
    // ------------------------------------------------------------------

    function auctionCount() external view returns (uint256) {
        return _auctions.length;
    }

    function getAuction(
        uint256 auctionId
    )
        external
        view
        returns (
            address seller,
            string memory itemLabel,
            uint64 endTime,
            State state,
            uint32 bidCount,
            euint64 highestBid,
            euint32 winnerIndex,
            euint64 reservePrice,
            uint64 clearWinningBid,
            address clearWinner,
            bool reserveMet
        )
    {
        Auction storage a = _auctions[auctionId];
        return (
            a.seller,
            a.itemLabel,
            a.endTime,
            a.state,
            uint32(a.bidders.length),
            a.highestBid,
            a.winnerIndex,
            a.reservePrice,
            a.clearWinningBid,
            a.clearWinner,
            a.reserveMet
        );
    }

    function getBidders(uint256 auctionId) external view returns (address[] memory) {
        return _auctions[auctionId].bidders;
    }

    /// @notice Encrypted escrow (effective bid) handle of a bidder. Only
    ///         ACL-authorized parties (this contract; the bidder via token
    ///         transfer grants on refund) can decrypt related amounts; the
    ///         handle itself reveals nothing.
    function escrowHandleOf(uint256 auctionId, address bidder) external view returns (euint64) {
        return _auctions[auctionId].escrowOf[bidder];
    }
}
