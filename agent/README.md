# VeilDesk Agent Desk

An autonomous bidding desk for **VeilDesk**, a confidential sealed-bid
trading desk built on Zama FHE (FHEVM) and deployed to BSC testnet.
The desk watches sealed auctions, applies a ladder-plus-snipe bidding
strategy, and submits bids that are FHE-encrypted end to end: no bid
amount, balance, or strategy parameter ever appears in plaintext on
chain.

Everything in this directory runs **offline by default** — simulator,
tests, backtest and the demo CLI need no network, no keys and no
funds. A guarded live adapter for BSC testnet (chain 97) is included
as a skeleton; it cannot run without an explicit `--live` flag and a
testnet-only key, and there is no mainnet path anywhere in this code.

## Layout

| File | Purpose |
|---|---|
| `src/types.ts` | `Strategy`, `AuctionView` (public metadata only — no amounts), `OwnState`, `AgentDecision`, cVEIL unit helpers |
| `src/mockFhe.ts` | Mock FHE vault: opaque handles, `gt`/`le`/`select`/`add`/`sub`, ACL-enforced `publicDecrypt`/`userDecrypt` (reading without ACL throws) |
| `src/simulator.ts` | In-memory engine mirroring `SealedAuction` + `VeilToken` semantics exactly (see below) |
| `src/strategy.ts` | Pure, deterministic decision function: opening bid, ladder top-ups, snipe, stop conditions |
| `src/agent.ts` | `AgentDesk` poll loop, `ChainAdapter` interface, `SimulatorAdapter` (offline), `LiveAdapter` skeleton (BSC testnet), CLI |
| `src/backtest.ts` | Seeded synthetic backtest: rival bidders vs. the desk, win rate / price / budget-violation report |
| `test/` | mocha + chai suites for strategy, simulator privacy, backtest determinism, desk end-to-end, live-adapter guards |

## Auction semantics (mirrored from the contracts)

The simulator reproduces `contracts/SealedAuction.sol` and
`contracts/VeilToken.sol` rule for rule:

- **Cumulative escrow bids.** Each `placeBid` escrows an *additional*
  encrypted amount through the token operator mechanism
  (`VeilToken.setOperator` + `confidentialTransferFromEuint`). The
  ranking bid is the bidder's total escrow, so raises are monotone and
  a standing bid never shrinks.
- **Effective bid = min(bid, balance)**, computed under encryption
  (`select(le(...))`). Solvency is enforced without revealing balances
  and without a revert that would leak a comparison result.
- **Strict-`gt` ranking.** The encrypted highest bid and winner index
  update via `FHE.gt` + `FHE.select`. Ties keep the earlier bidder; a
  challenger must *strictly* beat the standing bid.
- **Close reveals three values only.** After the deadline, `close()`
  marks the winning bid, the winner index and the reserve price
  publicly decryptable. Every losing bid handle — and every escrow
  handle, including the winner's — stays encrypted forever.
- **Settle pays and refunds under encryption.** With the KMS
  decryption proof verified (`FHE.checkSignatures` on chain;
  `publicDecrypt` in the mock), the seller receives the winning
  amount and every losing escrow is refunded. If the reserve is not
  met (or there were no bids), all escrows are refunded and the seller
  receives nothing.
- **Guards.** Seller cannot bid, bids at/after `endTime` revert,
  bidding requires an unexpired operator grant, at most 64 distinct
  bidders, seller may cancel only before the first bid.

## The strategy

`decide(strategy, view, own)` is a pure function of public metadata
and the desk's own state:

1. **Opening bid** — 60% of `maxPrice`, capped by `budget`. Shading
   the open preserves surplus against thin competition; cumulative
   escrow means the opening amount is never wasted.
2. **Ladder top-ups** — when the public `bidCount` rises above the
   count observed at the desk's last bid (a new rival entered — the
   only competition signal the chain reveals), raise total escrow by
   `incrementBps` of the current escrow, up to the cap.
3. **Snipe** — inside the final `snipeWindowSec` seconds, bid straight
   to the cap. Rivals cannot react to a bid they cannot see, and
   because ties keep the earlier bidder, the snipe must be the full
   cap rather than a marginal raise.

Hard invariants (unit-tested): total escrow never exceeds
`min(maxPrice, budget)`; no bid is placed when the auction is not
open, the deadline has passed, the cap is reached, the budget is
exhausted, or `maxTopUps` top-ups have been used.

## Privacy argument

- **Bids never plaintext on chain.** Live bids are encrypted
  client-side with the Zama relayer SDK
  (`createEncryptedInput(...).add64(amount).encrypt()`); the chain
  receives a ciphertext handle and an input proof. Balances, escrows,
  the reserve and the current leader are `euint64` handles.
- **Strategy never plaintext on chain.** `maxPrice`, `budget`, the
  ladder step and the snipe window exist only in this process. On
  chain, observers see `BidPlaced(auctionId, bidder, bidCount)` — the
  fact that a bid happened and the distinct-bidder count, never a
  size, never whether it is winning. Even bid *timing* reveals little:
  the desk's ladder reacts to public bidder counts, not amounts.
- **The desk cannot see rivals either.** `AuctionView` has no amount
  fields by construction, and the `ChainAdapter` interface has no
  method to read another bidder's amount. The strategy's only inputs
  are public metadata and the desk's own escrow accounting.
- **Losing bids stay sealed forever.** `close()` reveals exactly the
  winning bid, winner index and reserve. The simulator tests prove
  the mock equivalent: loser (and winner) escrow handles refuse
  `publicDecrypt` and `userDecrypt` for every non-auction account,
  before and after settlement.
- **Selective disclosure stays selective.** Balance handles are
  decryptable only by their owner (and the token contract); escrow
  handles only by the auction contract — mirroring the contracts'
  `FHE.allow` / `FHE.allowThis` grants.

## Running

All commands run from the repo root. Amounts on the CLI are decimal
cVEIL (6 decimals on chain).

```bash
# Unit + integration tests (offline)
npx mocha --require ts-node/register agent/test/*.test.ts

# Backtest: 200 seeded scenarios, compact summary table
npx ts-node agent/src/backtest.ts --scenarios 200 --seed 42
# optional: --increment-bps 500 --snipe-window 15 --max-top-ups 6
#           --budget-factor 1.0 --min-rivals 2 --max-rivals 5

# Offline demo: simulated auction, two rivals, ladder + snipe, settle
npx ts-node agent/src/agent.ts --max-price 500 --budget 500
```

## Live mode (BSC testnet skeleton)

The live adapter targets **BSC testnet (chain 97) only**, with
testnet faucet funds only. It refuses to construct unless all of the
following hold, and re-verifies `chainId === 97` before signing:

- the explicit `--live` CLI flag (or `live: true` in code),
- `VEIL_TESTNET_PRIVATE_KEY` — a throwaway testnet-only key,
- `VEIL_TOKEN_ADDRESS` and `VEIL_AUCTION_ADDRESS` — deployed testnet
  contracts,
- `VEIL_RPC_URL` (optional; defaults to
  `https://data-seed-prebsc-1-s1.binance.org:8545/`).

Bid encryption additionally needs the chain-97 FHEVM deployment
addresses in `VEIL_FHEVM_*` env vars (ACL, KMS, input verifier,
verifiers, gateway chain id, relayer URL); until those are set, live
`placeBid` throws a descriptive error rather than guessing. Before
its first bid the adapter calls `VeilToken.setOperator` for the
auction contract, as the contracts require.

```bash
VEIL_TESTNET_PRIVATE_KEY=0x... \
VEIL_TOKEN_ADDRESS=0x... \
VEIL_AUCTION_ADDRESS=0x... \
npx ts-node agent/src/agent.ts --live --auction 0 --max-price 500 --budget 500
```

Never put a real-funds key in `VEIL_TESTNET_PRIVATE_KEY`. The desk is
designed so that the worst case of a compromised testnet key is the
loss of worthless testnet faucet tokens.

## Design notes

- **Units.** All amounts are `bigint` cVEIL base units
  (1 cVEIL = 1_000_000n), matching the on-chain `euint64` amounts and
  keeping strategy arithmetic exact.
- **Determinism.** The strategy is a pure function; the backtest RNG
  is mulberry32 seeded per run; the simulator clock is manual. The
  only nondeterminism anywhere is mock-FHE handle randomness, which
  cannot affect values or outcomes.
- **Mock FHE is a test double, not cryptography.** It enforces the
  ACL rules so tests exercise the real privacy surface, but plaintext
  exists inside the vault. Nothing in `src/mockFhe.ts` should be
  mistaken for production encryption.
