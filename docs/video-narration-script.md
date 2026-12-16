# VeilDesk demo video narration script (3 minutes)

The delivered video (demo/veildesk-demo.mp4) is a screen recording of the
real frontend guided demo with on-screen captions. This script is the
voice-over text matched to each segment, for re-recording with a human
voice if desired.

## 0:00-0:20 — Problem
"Every onchain trade broadcasts your strategy. Balances, bid sizes, price
limits — all public, all exploitable. VeilDesk is a trading desk where
the chain verifies everything and reveals nothing."

## 0:20-0:50 — Encrypted balances
"This is cVEIL, a confidential token on BNB Smart Chain built with the
Zama Protocol. My balance on chain is a ciphertext handle. Only I can
decrypt it — watch: the owner decrypts, everyone else sees a lock."

## 0:50-1:30 — Sealed bids and the agent desk
"Auctions here are sealed-bid. Bids are encrypted before they leave the
browser, escrowed in cVEIL, and ranked by the contract under FHE. The
agent desk trades autonomously against a private strategy — max price,
budget, ladder, snipe — and none of it ever appears in plaintext.
The chain view shows handles and bid counts. Nothing else."

## 1:30-2:10 — Close: winner-only decryption
"At the deadline, exactly three values become decryptable: the winning
bid, the winner, and the reserve. Losing bids stay encrypted forever —
not hidden by policy, but by cryptography. Settlement verifies the KMS
proof on chain, pays the seller the encrypted amount, and refunds every
loser."

## 2:10-2:40 — Auditor selective disclosure
"Privacy does not mean unaccountable. An owner can disclose one balance
to an auditor. The admin can disclose the aggregate total supply — and
only the aggregate. Individual balances stay locked."

## 2:40-3:00 — Close
"VeilDesk: confidential DeFi where verification is public and amounts
are not. Built on the Zama Protocol for BNB Chain. Testnet demo,
contracts, tests and proof transcripts are in the repository."
