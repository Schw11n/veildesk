# VeilDesk confidentiality proof — local FHE mock run
Run at 2026-12-16T04:01:46.570Z (Hardhat mock FHEVM; identical contract flow to BSC testnet)
VeilToken: 0x5FbDB2315678afecb367f032d93F642f64180aa3
SealedAuction: 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512

Bidder 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 minted cVEIL; balance handle on chain: 0x1552fcf6117b241216368c8b2935673b9476efdbc9ff0000000000007a690500
Bidder 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC minted cVEIL; balance handle on chain: 0x641359850a96a2682f91b51e373609883abec302b9ff0000000000007a690500
Bidder 0x90F79bf6EB2c4f870365E785982E1f101E93b906 minted cVEIL; balance handle on chain: 0xe09f22a9f6613e912da950695adeadfd33ba6528f6ff0000000000007a690500
Auction 0 created (tx 0x69439f6b2635430e31fb9e530b9ee7fbc4bf689855689d2145748bed46dfc7fe); reserve stored as ciphertext handle.
Sealed bid by 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 (tx 0x2258992c49cdeb66721c5cdb4c6d70fb77924c9503371a946598d35e05d8751b); escrow handle: 0xdf07fcbd12fea47c664eda982596c8b0783c6ecba5ff0000000000007a690500
Sealed bid by 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC (tx 0x0ab8871bfbc4ed6e3fc87b69c81c56a732efe6f2b446954be8d141fbf9eb38d8); escrow handle: 0x10e9664737918f7f6a5065166a449d38318d401ef2ff0000000000007a690500
Sealed bid by 0x90F79bf6EB2c4f870365E785982E1f101E93b906 (tx 0x00e1ea69819c07c13174ef4c091938e489a103c25cf534a6022b0dd907588e54); escrow handle: 0x90367a65b82280583e7d281f64e1eb72b5a648497cff0000000000007a690500
While open, public view shows only: bidCount=3, state=0
Highest-bid handle (ciphertext): 0x051333da4811da118f10b1faa50eed04e2cd728399ff0000000000007a690500
Winner-index handle (ciphertext): 0xb7f2ba13cf0827f29f14eb28a27867e97d2143e7dcff0000000000007a690400
Public decryption before close: BLOCKED (expected)
After close, public decryption reveals ONLY: winningBid=450000000 winnerIndex=2 reserve=100000000
Losing bid (Alice) public decryption: BLOCKED — stays encrypted forever (expected)
Settled (tx 0x86f1325ef3670d176810f235dfea194c9761ebef2db614b4a23342627a839f45) after on-chain FHE.checkSignatures verification of the KMS proof.
Seller balance after settlement: 450000000 (winning bid, paid as ciphertext)
Winner (Bob) balance: 4550000000; losers refunded: Alice=5000000000, Carol=5000000000
Auditor selectively disclosed Carol balance: 5000000000 (only after her explicit grant)
Auditor aggregate-only view: totalSupply=15000000000 (individual balances remain locked)
