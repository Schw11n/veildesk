// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {VeilConfig} from "./VeilConfig.sol";

/// @title VeilToken (cVEIL)
/// @notice A confidential fungible token in the spirit of ERC-7984, built on
///         the Zama Protocol (FHEVM). Balances and transfer amounts are
///         FHE ciphertexts (euint64 handles); the chain only ever sees
///         opaque handles, never plaintext amounts.
///
/// Privacy model:
///  - A balance handle is decryptable only by its owner (ACL grant issued
///    on every balance update) and by this contract.
///  - An owner may selectively disclose their own balance to an auditor
///    address (`grantBalanceView`). FHE ACL grants are persistent; this is
///    documented behaviour of the Zama Protocol and is surfaced in the UI.
///  - The aggregate encrypted total supply can be disclosed to an auditor
///    role by the token admin (`grantAggregateView`) without exposing any
///    individual balance: selective disclosure of totals only.
///  - Transfers never revert on insufficient balance (that would leak a
///    comparison result); instead the transferred amount silently becomes
///    min(amount, balance) via FHE.select, so the moved amount is always
///    fully backed and can serve as an auction's effective bid.
contract VeilToken {
    string public constant name = "VeilDesk Confidential Token";
    string public constant symbol = "cVEIL";
    uint8 public constant decimals = 6;

    /// @notice Per-call faucet cap (plaintext cap, encrypted amount).
    uint64 public constant FAUCET_CAP = 10_000 * 10 ** 6;
    /// @notice Minimum seconds between two faucet mints for one address.
    uint256 public constant FAUCET_COOLDOWN = 60;

    address public immutable admin;

    mapping(address => euint64) private _balances;
    euint64 private _totalSupply;

    /// @notice Operator approvals (ERC-7984 style): owner => operator => until.
    mapping(address => mapping(address => uint48)) private _operators;

    mapping(address => uint256) public lastFaucetAt;

    event ConfidentialMint(address indexed to);
    event ConfidentialTransfer(address indexed from, address indexed to);
    event OperatorSet(address indexed owner, address indexed operator, uint48 until);
    event BalanceViewGranted(address indexed owner, address indexed viewer);
    event AggregateViewGranted(address indexed viewer);

    error NotAdmin();
    error FaucetCooldown(uint256 retryAt);
    error NotOperator(address owner, address operator);
    error ZeroAddress();

    constructor() {
        VeilConfig.setCoprocessor();
        admin = msg.sender;
        // _totalSupply stays uninitialized until the first mint; the FHE
        // library auto-initializes uninitialized handles to encrypted 0
        // inside arithmetic ops. Keeping the constructor FHE-free also
        // makes deployment work before any coprocessor interaction.
    }

    function _ensureSupply() internal {
        if (!FHE.isInitialized(_totalSupply)) {
            _totalSupply = FHE.asEuint64(0);
            FHE.allowThis(_totalSupply);
        }
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice Returns the encrypted balance handle of `account`.
    /// @dev The handle is only decryptable by ACL-authorized parties.
    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    /// @notice Returns the encrypted aggregate total supply handle.
    function confidentialTotalSupply() external view returns (euint64) {
        return _totalSupply;
    }

    function isOperator(address owner, address operator) public view returns (bool) {
        return _operators[owner][operator] >= block.timestamp;
    }

    // ------------------------------------------------------------------
    // Faucet mint (testnet demo token — worthless by design)
    // ------------------------------------------------------------------

    /// @notice Mints an encrypted amount to the caller, capped at FAUCET_CAP.
    /// @dev The cap is enforced homomorphically: amount = min(amount, cap).
    function faucetMint(externalEuint64 encAmount, bytes calldata inputProof) external returns (euint64 minted) {
        uint256 retryAt = lastFaucetAt[msg.sender] + FAUCET_COOLDOWN;
        if (block.timestamp < retryAt) revert FaucetCooldown(retryAt);
        lastFaucetAt[msg.sender] = block.timestamp;

        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        euint64 cap = FHE.asEuint64(FAUCET_CAP);
        minted = FHE.select(FHE.le(amount, cap), amount, cap);

        _balances[msg.sender] = FHE.add(_balances[msg.sender], minted);
        _totalSupply = FHE.add(_totalSupply, minted);

        FHE.allowThis(_balances[msg.sender]);
        FHE.allow(_balances[msg.sender], msg.sender);
        FHE.allowThis(_totalSupply);
        FHE.allow(minted, msg.sender);

        emit ConfidentialMint(msg.sender);
    }

    // ------------------------------------------------------------------
    // Transfers
    // ------------------------------------------------------------------

    /// @notice Confidential transfer of an encrypted amount.
    /// @return transferred The amount actually moved (zero if the sender
    ///         balance was insufficient — computed under encryption).
    function confidentialTransfer(
        address to,
        externalEuint64 encAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred) {
        if (to == address(0)) revert ZeroAddress();
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        transferred = _transfer(msg.sender, to, amount);
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, to);
    }

    /// @notice Confidential transfer of an already-internal encrypted amount
    ///         from the caller's own balance. Used by contracts (e.g. the
    ///         auction) that hold escrowed cVEIL.
    function confidentialTransferEuint(address to, euint64 amount) external returns (euint64 transferred) {
        if (to == address(0)) revert ZeroAddress();
        transferred = _transfer(msg.sender, to, amount);
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, to);
    }

    /// @notice Operator-mediated confidential transfer of an internal amount.
    /// @dev The caller must be an unexpired operator of `from`. This is how
    ///      the sealed-bid auction escrows bids without ever learning them.
    function confidentialTransferFromEuint(
        address from,
        address to,
        euint64 amount
    ) external returns (euint64 transferred) {
        if (to == address(0)) revert ZeroAddress();
        if (!isOperator(from, msg.sender)) revert NotOperator(from, msg.sender);
        transferred = _transfer(from, to, amount);
        FHE.allow(transferred, from);
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, to);
    }

    /// @notice Operator-mediated confidential transfer of an encrypted input.
    function confidentialTransferFrom(
        address from,
        address to,
        externalEuint64 encAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred) {
        if (to == address(0)) revert ZeroAddress();
        if (!isOperator(from, msg.sender)) revert NotOperator(from, msg.sender);
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        transferred = _transfer(from, to, amount);
        FHE.allow(transferred, from);
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, to);
    }

    function _transfer(address from, address to, euint64 amount) internal returns (euint64 transferred) {
        euint64 fromBalance = _balances[from];
        // Insufficient balance => transfer what is available (min). Never
        // revert: a revert would leak the (encrypted) comparison outcome
        // to observers. The min() semantics also let the auction treat the
        // moved amount as a bidder's effective, fully-backed bid.
        transferred = FHE.select(FHE.le(amount, fromBalance), amount, fromBalance);

        _balances[from] = FHE.sub(fromBalance, transferred);
        _balances[to] = FHE.add(_balances[to], transferred);

        FHE.allowThis(_balances[from]);
        FHE.allow(_balances[from], from);
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
        FHE.allowThis(transferred);

        emit ConfidentialTransfer(from, to);
    }

    // ------------------------------------------------------------------
    // Operators & selective disclosure
    // ------------------------------------------------------------------

    /// @notice Authorizes `operator` to move the caller's cVEIL until `until`.
    function setOperator(address operator, uint48 until) external {
        if (operator == address(0)) revert ZeroAddress();
        _operators[msg.sender][operator] = until;
        emit OperatorSet(msg.sender, operator, until);
    }

    /// @notice Selectively discloses the caller's own balance to `viewer`
    ///         (e.g. an auditor). The viewer gains read-only decryption
    ///         rights for the caller's current and future balance handles
    ///         only insofar as new grants are issued on updates — each new
    ///         balance handle re-grants the owner; auditors should be
    ///         re-granted after activity. Grants cannot be revoked under
    ///         the Zama ACL model.
    function grantBalanceView(address viewer) external {
        if (viewer == address(0)) revert ZeroAddress();
        FHE.allow(_balances[msg.sender], viewer);
        emit BalanceViewGranted(msg.sender, viewer);
    }

    /// @notice Grants an auditor decryption rights for the aggregate
    ///         encrypted total supply only — never for individual balances.
    function grantAggregateView(address viewer) external {
        if (msg.sender != admin) revert NotAdmin();
        if (viewer == address(0)) revert ZeroAddress();
        _ensureSupply();
        FHE.allow(_totalSupply, viewer);
        emit AggregateViewGranted(viewer);
    }

    /// @notice Re-grants the aggregate view after supply changes. The admin
    ///         calls this so an auditor's aggregate handle stays current.
    function refreshAggregateView(address viewer) external {
        if (msg.sender != admin) revert NotAdmin();
        FHE.allow(_totalSupply, viewer);
        emit AggregateViewGranted(viewer);
    }
}
