# VeilDesk — confidential agent treasury & sealed-bid trading desk

**BNB Chain Privacy Hackathon · Zama track (Confidential Onchain Finance)**
Target category: **Confidential DeFi & Yield**

VeilDesk is a trading desk where nothing about your money is public except
that you showed up. Treasury balances, bids, reserves and settlement amounts
are FHE ciphertexts on BNB Smart Chain, computed on with the
[Zama Protocol](https://docs.zama.org/protocol). Sealed-bid auctions rank
encrypted bids homomorphically; autonomous agents trade against a private
strategy that never touches the chain in plaintext; auditors see exactly
what they are granted — an aggregate total, or one disclosed balance —
and nothing else.

![VeilDesk desk overview](frontend/screenshots/01-desk-overview.png)

## The problem

Onchain trading leaks strategy. A public order book or a visible treasury
balance tells competitors your size, your urgency and your price limits
before you trade. Institutions and agent-operated treasuries cannot run
serious flow on rails where every amount is world-readable. The usual
answers (mixers, offchain matching, trusted enclaves) trade verifiability
away.

VeilDesk keeps the chain's guarantees — escrow, ranking, settlement,
proofs — and removes only the amounts.

## Privacy design: what stays private, who sees what

| Data | Public chain view | Owner | Counterparty | Auditor (granted) |
| --- | --- | --- | --- | --- |
| cVEIL balance | ciphertext handle | decrypts own | — | only if owner grants |
| Transfer amount | ciphertext handle | yes (sender/receiver) | yes | only if granted |
| Auction reserve | ciphertext handle | seller | — | revealed at close |
| Bid amount | ciphertext handle | bidder | — | **never** (losers) |
| Current leader / highest bid | ciphertext handles | — | — | revealed at close |
| Winning bid + winner | ciphertext until close | — | — | public after close |
| Total supply (aggregate) | ciphertext handle | — | — | admin-granted aggregate view |
| Bid count, timing, addresses | public | public | public | public |

Rules stay verifiable because the contract itself computes on ciphertexts:

- **Solvency without disclosure.** Bids are escrowed in cVEIL through the
  token's operator mechanism. The token moves `min(bid, balance)` under
  FHE, so the escrowed amount *is* the effective bid — a bidder can never
  win with money they do not have, and nobody learns their balance.
- **Ranking without revelation.** `FHE.gt` + `FHE.select` maintain an
  encrypted highest bid and encrypted winner index. Strict `>` means ties
  keep the earlier bidder. Observers see a bid *happened*, never whether
  it leads.
- **Winner-only decryption.** `close()` marks exactly three handles
  publicly decryptable: winning bid, winner index, reserve. Losing bid
  handles are never marked; they remain ciphertexts forever.
- **Proof-checked settlement.** `settle()` calls `FHE.checkSignatures` to
  verify the KMS decryption proof on-chain before paying the seller the
  encrypted winning amount and refunding every losing escrow. A forged
  cleartext cannot settle (covered by tests).
- **Selective disclosure.** `grantBalanceView` lets an owner disclose one
  balance to an auditor; `grantAggregateView` lets the admin disclose the
  encrypted total supply only. FHE ACL grants are persistent by protocol
  design; the UI surfaces this.

## Architecture

```mermaid
flowchart LR
    subgraph Client
        UI[Web desk<br/>frontend/]
        AG[Agent desk<br/>agent/]
    end
    subgraph BSC[BSC testnet · chain 97]
        VT[VeilToken cVEIL<br/>encrypted balances]
        SA[SealedAuction<br/>FHE ranking + escrow]
        FHE[Zama Protocol<br/>ACL · FHEVMExecutor · KMSVerifier]
    end
    REL[Zama relayer<br/>input encryption + decryption]
    UI -->|encrypted inputs| REL
    AG -->|encrypted bids| REL
    REL --> VT
    REL --> SA
    SA -->|operator escrow| VT
    VT --> FHE
    SA --> FHE
    SA -->|close: 3 handles publicly decryptable| REL
    REL -->|KMS proof| SA
```

- **`contracts/VeilToken.sol`** — ERC-7984-style confidential token
  (6 decimals): encrypted balances/transfers, faucet mint with an
  FHE-enforced cap, operator approvals, selective disclosure.
- **`contracts/SealedAuction.sol`** — sealed-bid first-price auctions:
  encrypted reserve, cumulative escrowed bids, encrypted ranking,
  winner-only public decryption, proof-verified settlement, loser refunds.
- **`contracts/VeilConfig.sol`** — resolves the Zama coprocessor config;
  BNB Smart Chain testnet uses the official Zama deployment addresses
  (ACL `0x9Adac873Ae2f737AF011f0778305Cff0B220ac36`, FHEVMExecutor
  `0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08`, KMSVerifier
  `0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB`).
- **`agent/`** — autonomous desk: strategy engine (ladder + snipe, hard
  budget/max-price caps), contract-faithful simulator with mock FHE,
  seeded backtester, guarded live adapter for BSC testnet.
- **`frontend/`** — static desk UI (GitHub Pages-ready) with a
  contract-faithful local simulation and a guided demo; BSC testnet
  addresses are injected by the deploy script.

## Contract addresses

| Network | VeilToken | SealedAuction |
| --- | --- | --- |
| BSC testnet (97) | [`0xa5723D3FAE55D2228e553B7A3f94BA961e49C8F9`](https://testnet.bscscan.com/address/0xa5723D3FAE55D2228e553B7A3f94BA961e49C8F9) | [`0xc9D28BB5234c3D2755cd3A69D9a2581363aeA366`](https://testnet.bscscan.com/address/0xc9D28BB5234c3D2755cd3A69D9a2581363aeA366) |

Deployed 2026-12-16 from `0x07C6044d54ef28DB0d548b08d2e8d7382C6E66DC`
(free faucet tBNB only). The full on-chain confidentiality proof —
three sealed bids (200/450/300 cVEIL) as ciphertext handles,
winner-only decryption, settlement with the KMS proof verified
on-chain (tx
[`0x36768fe5…`](https://testnet.bscscan.com/tx/0x36768fe5704e86093cecb6ecca4b7a2c8d48cc63b33acf5edc15ba85886d84a2))
— is transcribed in
[`docs/confidentiality-proof.md`](docs/confidentiality-proof.md);
deployment record in
[`deployments/bscTestnet-97.json`](deployments/bscTestnet-97.json).
Live demo: https://schw11n.github.io/veildesk/ (guided tour, no
wallet needed; the identical flow runs against the local mock FHE
engine, labelled in the UI).

## Run it

```bash
npm install

# Contract tests (Hardhat FHE mock) — 20 tests
npm test

# Agent tests + backtest — 58 tests
npm run test:agent
npm run backtest

# Local confidentiality proof transcript
npx hardhat node &            # terminal 1
npm run proof:local           # terminal 2

# Web desk (local simulation + guided demo)
cd frontend && ./serve.sh     # http://localhost:8080
```

## Deploy (BSC testnet)

The contracts above are already deployed; to redeploy from scratch:

1. Fund a deployer address with free tBNB from any faucet
   (official: https://www.bnbchain.org/en/testnet-faucet) and set
   `DEPLOYER_PRIVATE_KEY` in `.env` (see `.env.example`).
2. `./scripts/fund-and-deploy.sh` — deploys both contracts, patches the
   frontend config, and runs the end-to-end proof
   (`docs/confidentiality-proof.md`) with tx hashes and ciphertext
   handles.

Testnet only. No mainnet, no real funds anywhere in this project.

## Screenshots

| | |
| --- | --- |
| ![Owner-only balance decryption](frontend/screenshots/02-wallet-decrypted-balance.png) | ![Agent desk bidding blind](frontend/screenshots/03-agent-desk-bidding.png) |
| ![Winner-only reveal at close](frontend/screenshots/04-close-decrypt-settle.png) | ![Auditor selective disclosure](frontend/screenshots/05-auditor-selective-disclosure.png) |

## Test results

- Contracts: **20 passing** (encrypted mint/transfer/ACL, faucet cap +
  cooldown, operator flows, auditor disclosure, 3-bidder lifecycle,
  ties, cumulative top-ups, reserve-not-met refunds, balance-capped
  effective bids, deadline/close guards, forged-proof rejection,
  winner-only decryption with loser handles blocked).
- Agent: **58 passing** (strategy caps/ladder/snipe, simulator ranking
  and privacy rules, backtest determinism, zero budget violations across
  1,000 seeded scenarios).

## Licence

MIT — see [LICENSE](LICENSE).
