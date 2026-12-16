/**
 * In-memory auction engine mirroring SealedAuction + VeilToken semantics.
 *
 * Every amount is an encrypted handle in MockFhe; this class never holds
 * a plaintext bid, balance, or reserve except at the exact moments the
 * real contracts reveal one:
 *
 *  - Bids are CUMULATIVE: placeBid escrows an additional amount through
 *    the token operator mechanism and the ranking bid is the bidder's
 *    total escrow. Raises are monotone; a standing bid never shrinks.
 *  - The escrowed (effective) increment is min(requested, balance),
 *    computed under encryption via select(le(...)) — solvency is
 *    enforced without revealing any balance.
 *  - Ranking uses strict FHE.gt + FHE.select on handles. Ties keep the
 *    earlier bidder; a challenger must strictly beat the standing bid.
 *  - close() marks exactly three handles publicly decryptable: the
 *    winning bid, the winner index, and the reserve. Every losing bid
 *    handle (and every escrow handle, including the winner's) stays
 *    encrypted forever.
 *  - settle() public-decrypts those three handles (the mock equivalent
 *    of verifying the KMS proof with FHE.checkSignatures), then pays the
 *    seller the winning amount and refunds every losing escrow. If the
 *    reserve is not met (or there were no bids), everyone is refunded
 *    and the seller receives nothing.
 *
 * ACL grants mirror the Solidity: balance handles are decryptable by
 * their owner and the token contract; escrow / ranking handles only by
 * the auction contract. Tests can therefore prove that a loser cannot
 * decrypt anyone's bid — including, via the escrow handle, their own.
 *
 * Time is a manual clock (nowSec / advanceTime) so tests and backtests
 * are fully deterministic and offline.
 */

import { Handle, MockFhe } from "./mockFhe";
import { AuctionState, AuctionView, Settlement } from "./types";

/** Simulated contract identities used for ACL grants (FHE.allowThis). */
export const TOKEN_CONTRACT = "veil-token-contract";
export const AUCTION_CONTRACT = "sealed-auction-contract";

/** VeilToken.FAUCET_CAP: 10_000 cVEIL in base units. */
export const FAUCET_CAP = 10_000n * 1_000_000n;

/** SealedAuction.MAX_BIDDERS. */
export const MAX_BIDDERS = 64;

interface AuctionRecord {
  seller: string;
  itemLabel: string;
  endTime: number;
  state: AuctionState;
  reserveHandle: Handle;
  highestBidHandle: Handle;
  winnerIndexHandle: Handle;
  bidders: string[];
  escrowOf: Map<string, Handle>;
  hasBid: Set<string>;
  clearWinningBid: bigint;
  clearWinner: string | null;
  reserveMet: boolean;
}

export class SealedAuctionSimulator {
  /** The mock FHE vault. Exposed so tests can attempt (and fail) decrypts. */
  readonly fhe = new MockFhe();

  private now = 0;
  private readonly balances = new Map<string, Handle>();
  private readonly operators = new Map<string, Map<string, number>>();
  private readonly auctions: AuctionRecord[] = [];

  constructor(startTimeSec = 0) {
    this.now = startTimeSec;
  }

  // ------------------------------------------------------------------
  // Clock
  // ------------------------------------------------------------------

  nowSec(): number {
    return this.now;
  }

  setNow(sec: number): void {
    this.now = sec;
  }

  advanceTime(deltaSec: number): void {
    this.now += deltaSec;
  }

  // ------------------------------------------------------------------
  // Token (VeilToken surface the auction relies on)
  // ------------------------------------------------------------------

  /**
   * Faucet mint, capped at FAUCET_CAP like VeilToken.faucetMint.
   * (The 60-second cooldown is a rate limit, not auction semantics, and
   * is not modelled offline.)
   */
  faucetMint(to: string, amount: bigint): void {
    const capped = this.fhe.min(this.fhe.encrypt(amount), this.fhe.encrypt(FAUCET_CAP));
    const next = this.fhe.add(this.balanceHandleOf(to), capped);
    this.grantBalance(next, to);
    this.balances.set(to, next);
  }

  /** VeilToken.setOperator: authorize `operator` until `untilSec`. */
  setOperator(owner: string, operator: string, untilSec: number): void {
    let byOperator = this.operators.get(owner);
    if (!byOperator) {
      byOperator = new Map<string, number>();
      this.operators.set(owner, byOperator);
    }
    byOperator.set(operator, untilSec);
  }

  isOperator(owner: string, operator: string): boolean {
    // On chain, an unset grant reads 0 and block.timestamp is always
    // > 0, so unset means "not an operator". The manual clock can sit
    // at 0, so require an explicit grant entry as well as expiry.
    const until = this.operators.get(owner)?.get(operator);
    return until !== undefined && until >= this.now;
  }

  /** Encrypted balance handle of `account` (reveals nothing by itself). */
  balanceHandleOf(account: string): Handle {
    let handle = this.balances.get(account);
    if (!handle) {
      handle = this.fhe.encrypt(0n);
      this.grantBalance(handle, account);
      this.balances.set(account, handle);
    }
    return handle;
  }

  /**
   * Plaintext balance, obtained the legitimate way: userDecrypt with the
   * owner's own ACL grant. Throws for anyone else (see MockFhe).
   */
  balanceOf(account: string): bigint {
    return this.fhe.userDecrypt(this.balanceHandleOf(account), account);
  }

  // ------------------------------------------------------------------
  // Auction lifecycle (SealedAuction surface)
  // ------------------------------------------------------------------

  createAuction(seller: string, itemLabel: string, durationSec: number, reserve: bigint): number {
    if (durationSec <= 0) {
      throw new Error("InvalidDuration");
    }
    const reserveHandle = this.fhe.encrypt(reserve);
    const highestBidHandle = this.fhe.encrypt(0n);
    const winnerIndexHandle = this.fhe.encrypt(0n);
    this.fhe.allow(reserveHandle, AUCTION_CONTRACT);
    this.fhe.allow(highestBidHandle, AUCTION_CONTRACT);
    this.fhe.allow(winnerIndexHandle, AUCTION_CONTRACT);

    const id = this.auctions.length;
    this.auctions.push({
      seller,
      itemLabel,
      endTime: this.now + durationSec,
      state: "Open",
      reserveHandle,
      highestBidHandle,
      winnerIndexHandle,
      bidders: [],
      escrowOf: new Map<string, Handle>(),
      hasBid: new Set<string>(),
      clearWinningBid: 0n,
      clearWinner: null,
      reserveMet: false,
    });
    return id;
  }

  /**
   * Place (or raise) a sealed bid by escrowing `amount` MORE cVEIL.
   * The effective increment is min(amount, balance) under encryption;
   * the ranking bid is the bidder's new total escrow.
   */
  placeBid(auctionId: number, bidder: string, amount: bigint): void {
    const a = this.record(auctionId);
    if (a.state !== "Open") {
      throw new Error(`AuctionNotOpen(${auctionId})`);
    }
    if (this.now >= a.endTime) {
      throw new Error(`BiddingEnded(${auctionId})`);
    }
    if (bidder === a.seller) {
      throw new Error(`SellerCannotBid(${auctionId})`);
    }
    if (!this.isOperator(bidder, AUCTION_CONTRACT)) {
      throw new Error(`NotOperator(${bidder}, ${AUCTION_CONTRACT})`);
    }

    let bidderIdx: number;
    if (!a.hasBid.has(bidder)) {
      if (a.bidders.length >= MAX_BIDDERS) {
        throw new Error(`TooManyBidders(${auctionId})`);
      }
      a.bidders.push(bidder);
      a.hasBid.add(bidder);
      const zeroEscrow = this.fhe.encrypt(0n);
      this.fhe.allow(zeroEscrow, AUCTION_CONTRACT);
      a.escrowOf.set(bidder, zeroEscrow);
      bidderIdx = a.bidders.length; // 1-based
    } else {
      bidderIdx = a.bidders.indexOf(bidder) + 1;
    }

    // Escrow min(amount, balance) under encryption, moving it from the
    // bidder's balance to the auction contract's balance.
    const requested = this.fhe.encrypt(amount);
    const escrowed = this.fhe.min(requested, this.balanceHandleOf(bidder));
    this.transferEncrypted(bidder, AUCTION_CONTRACT, escrowed);

    // Ranking bid = total escrow (cumulative).
    const rankingBid = this.fhe.add(a.escrowOf.get(bidder) as Handle, escrowed);
    this.fhe.allow(rankingBid, AUCTION_CONTRACT);
    a.escrowOf.set(bidder, rankingBid);

    // Rank under encryption. Strict gt keeps the earlier bidder on ties.
    const wins = this.fhe.gt(rankingBid, a.highestBidHandle);
    const newHighest = this.fhe.select(wins, rankingBid, a.highestBidHandle);
    const newWinnerIndex = this.fhe.select(wins, this.fhe.encrypt(BigInt(bidderIdx)), a.winnerIndexHandle);
    this.fhe.allow(newHighest, AUCTION_CONTRACT);
    this.fhe.allow(newWinnerIndex, AUCTION_CONTRACT);
    a.highestBidHandle = newHighest;
    a.winnerIndexHandle = newWinnerIndex;
  }

  /**
   * Close bidding after the deadline. Marks ONLY the winning bid, the
   * winner index, and the reserve publicly decryptable.
   */
  close(auctionId: number): void {
    const a = this.record(auctionId);
    if (a.state !== "Open") {
      throw new Error(`AuctionNotOpen(${auctionId})`);
    }
    if (this.now < a.endTime) {
      throw new Error(`BiddingStillOpen(${auctionId})`);
    }
    a.state = "Closed";
    this.fhe.makePubliclyDecryptable(a.highestBidHandle);
    this.fhe.makePubliclyDecryptable(a.winnerIndexHandle);
    this.fhe.makePubliclyDecryptable(a.reserveHandle);
  }

  /**
   * Settle a closed auction: public-decrypt the three revealed handles
   * (mock KMS proof), pay the seller if the reserve was met, refund
   * every escrow that was not paid out.
   */
  settle(auctionId: number): Settlement {
    const a = this.record(auctionId);
    if (a.state !== "Closed") {
      throw new Error(`AuctionNotClosed(${auctionId})`);
    }

    const clearWinningBid = this.fhe.publicDecrypt(a.highestBidHandle);
    const clearWinnerIndex = Number(this.fhe.publicDecrypt(a.winnerIndexHandle));
    const clearReserve = this.fhe.publicDecrypt(a.reserveHandle);

    a.state = "Settled";
    a.clearWinningBid = clearWinningBid;
    a.reserveMet = clearWinnerIndex !== 0 && clearWinningBid >= clearReserve;

    let winner: string | null = null;
    if (a.reserveMet) {
      winner = a.bidders[clearWinnerIndex - 1];
      a.clearWinner = winner;
      // Pay the seller the encrypted winning amount from escrow.
      this.transferEncrypted(AUCTION_CONTRACT, a.seller, a.highestBidHandle);
    }

    // Refund every escrow that was not paid out: all bidders when the
    // reserve was not met, otherwise every loser. The winner's escrow
    // equals the winning bid and was just paid to the seller.
    for (const bidder of a.bidders) {
      if (a.reserveMet && bidder === winner) {
        continue;
      }
      this.transferEncrypted(AUCTION_CONTRACT, bidder, a.escrowOf.get(bidder) as Handle);
    }

    return {
      auctionId,
      winner,
      winningBid: clearWinningBid,
      reserve: clearReserve,
      reserveMet: a.reserveMet,
    };
  }

  /** Seller may cancel before any bid is placed. */
  cancel(auctionId: number, caller: string): void {
    const a = this.record(auctionId);
    if (caller !== a.seller) {
      throw new Error(`NotSeller(${auctionId})`);
    }
    if (a.state !== "Open") {
      throw new Error(`AuctionNotOpen(${auctionId})`);
    }
    if (a.bidders.length !== 0) {
      throw new Error(`HasBids(${auctionId})`);
    }
    a.state = "Cancelled";
  }

  // ------------------------------------------------------------------
  // Views (public metadata and opaque handles only)
  // ------------------------------------------------------------------

  auctionCount(): number {
    return this.auctions.length;
  }

  /** Public metadata only — the same information the chain reveals. */
  getAuctionView(auctionId: number): AuctionView {
    const a = this.record(auctionId);
    return {
      id: auctionId,
      itemLabel: a.itemLabel,
      seller: a.seller,
      endTime: a.endTime,
      bidCount: a.bidders.length,
      state: a.state,
    };
  }

  getBidders(auctionId: number): string[] {
    return [...this.record(auctionId).bidders];
  }

  /** Encrypted escrow handle of a bidder. Decryptable by nobody but the auction. */
  escrowHandleOf(auctionId: number, bidder: string): Handle {
    const a = this.record(auctionId);
    const handle = a.escrowOf.get(bidder);
    if (!handle) {
      throw new Error(`no escrow for bidder ${bidder} on auction ${auctionId}`);
    }
    return handle;
  }

  /** Encrypted highest-bid handle (publicly decryptable only after close). */
  highestBidHandleOf(auctionId: number): Handle {
    return this.record(auctionId).highestBidHandle;
  }

  /** Encrypted winner-index handle (publicly decryptable only after close). */
  winnerIndexHandleOf(auctionId: number): Handle {
    return this.record(auctionId).winnerIndexHandle;
  }

  /** Encrypted reserve handle (publicly decryptable only after close). */
  reserveHandleOf(auctionId: number): Handle {
    return this.record(auctionId).reserveHandle;
  }

  /** Cleared settlement fields, meaningful after settle() (as on chain). */
  getSettlement(auctionId: number): Settlement {
    const a = this.record(auctionId);
    return {
      auctionId,
      winner: a.clearWinner,
      winningBid: a.clearWinningBid,
      reserve: a.state === "Settled" ? this.fhe.publicDecrypt(a.reserveHandle) : 0n,
      reserveMet: a.reserveMet,
    };
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private record(auctionId: number): AuctionRecord {
    const a = this.auctions[auctionId];
    if (!a) {
      throw new Error(`unknown auction ${auctionId}`);
    }
    return a;
  }

  private grantBalance(handle: Handle, owner: string): void {
    this.fhe.allow(handle, TOKEN_CONTRACT);
    this.fhe.allow(handle, owner);
  }

  /**
   * Move an encrypted amount between balances, re-granting ACL on the
   * new balance handles (FHE.allowThis + FHE.allow(owner) in Solidity).
   * Callers guarantee amount <= sender balance (escrow is min-capped;
   * settlement moves escrowed amounts), so no wrap can occur.
   */
  private transferEncrypted(from: string, to: string, amountHandle: Handle): void {
    const fromNext = this.fhe.sub(this.balanceHandleOf(from), amountHandle);
    this.grantBalance(fromNext, from);
    this.balances.set(from, fromNext);

    const toNext = this.fhe.add(this.balanceHandleOf(to), amountHandle);
    this.grantBalance(toNext, to);
    this.balances.set(to, toNext);
  }
}
