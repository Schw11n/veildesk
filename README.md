# VeilDesk — Frontend

Confidential sealed-bid trading desk (Zama FHE on BSC testnet). Static,
dependency-free web UI: `index.html` + `styles.css` + `app.js`. No build
step, no CDNs — it runs fully offline, which is exactly what a demo needs.

## Run

```bash
./serve.sh            # → http://localhost:8080
# or: python3 -m http.server 8080
```

GitHub Pages-ready: publish this directory as-is.

## What you're looking at

The page ships with a **local mock FHE engine** that mirrors the contract
semantics of `contracts/VeilToken.sol` and `contracts/SealedAuction.sol`
exactly:

- Balances, bids and reserves live in a private vault keyed by opaque
  32-byte ciphertext handles. The UI renders handles only; plaintext appears
  solely through ACL-authorized decrypt actions.
- Homomorphic ops (`add`, `sub`, `le`, `gt`, `select`) run in-engine:
  faucet cap `min(amount, 10,000)` under FHE, 60 s cooldown, transfers that
  silently move zero on insufficient balance (never revert — a revert would
  leak the comparison), cumulative escrow bids, strict-`>` ranking so ties
  keep the earlier bidder.
- `close()` marks only the winning bid, winner index and reserve publicly
  decryptable; `settle()` verifies the (simulated) KMS proof, pays the
  seller the encrypted amount and refunds losers. Losing bids stay sealed
  forever.
- Selective disclosure: `grantBalanceView` (owner → auditor) and
  `grantAggregateView` (admin → auditor, total supply only).

The mode is labelled in the UI: *“Local simulation (mock FHE) — identical
flow to BSC testnet deployment.”*

## Demo flow

On load, a scenario is pre-seeded: **Confidential treasury lot #1** is open
with two sealed bids (Alice secretly leads — nobody can tell). Click
**Run guided demo** for the six-step narrated walkthrough that drives the
demo video:

1. Mint confidential cVEIL
2. Create a sealed auction (encrypted reserve)
3. Agent desk bids blind toward its ceiling
4. Close the auction
5. Publicly decrypt the winner only, verify proof, settle
6. Auditor disclosure (balance grant + aggregate grant)

Panels: wallet (5 demo accounts incl. Auditor), faucet, create auction,
sealed auctions list, bid (cumulative top-up), agent desk (max price /
budget / increment / interval + private decision log), close-decrypt-settle
results, auditor selective-disclosure desk, BSC testnet status, and a
chain-view strip proving observers see only handles.

## Going live on BSC testnet

The deploy script fills the config at the top of `app.js`:

```js
const DEPLOYMENT = { chainId: 97, token: "", auction: "", ... };
```

With addresses present, the BSC Testnet panel links to BscScan. In live
mode the Zama relayer SDK encrypts every input (mint amounts, reserves,
bids) in the browser and produces the input proof the contracts verify —
plaintext never leaves the client. The mock engine is then swapped for the
SDK + contract calls behind the same UI actions. Until deployment, the
panel shows a graceful “deployment pending” state.

## Notes

- cVEIL is a worthless test token; simulation/testnet only, no real funds.
- FHE ACL grants are persistent and cannot be revoked (Zama model) — the
  auditor panel states this before granting.
- Screenshots of key screens live in `screenshots/`.
