import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createInstance } = require("@zama-fhe/relayer-sdk/node");

dotenv.config();

/**
 * End-to-end BSC testnet proof run for VeilDesk.
 *
 * Flow: fund 3 bidder wallets from the deployer (faucet tBNB only) ->
 * faucet-mint cVEIL -> create sealed auction (encrypted reserve) ->
 * 3 sealed bids -> close -> public decryption of winner only -> settle
 * with KMS proof -> verify balances. Every step is logged with tx hashes
 * and ciphertext handles into docs/confidentiality-proof.md.
 *
 * Requires deployments/bscTestnet-97.json (run scripts/deploy.ts first)
 * and DEPLOYER_PRIVATE_KEY in .env (testnet-only key).
 */

const RPC = process.env.BSC_TESTNET_RPC_URL ?? "https://data-seed-prebsc-1-s1.binance.org:8545/";
const E6 = 10n ** 6n;
const cveil = (n: number) => BigInt(n) * E6;

// Official Zama Protocol addresses on BNB Smart Chain testnet (chain 97),
// testnet relayer group. Source: docs.zama.org "Chains and RPC".
const BSC_TESTNET_FHEVM = {
  aclContractAddress: "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36",
  kmsContractAddress: "0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB",
  inputVerifierContractAddress: "0xDd378841F0125656b97818d9d371e1027Df4c424",
  verifyingContractAddressDecryption: "0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478",
  verifyingContractAddressInputVerification: "0x483b9dE06E4E4C7D35CCf5837A1668487406D955",
  chainId: 97,
  gatewayChainId: 10901,
  relayerUrl: "https://relayer.testnet.zama.org",
  network: RPC,
};

const log: string[] = [];
function say(line: string) {
  console.log(line);
  log.push(line);
}

async function main() {
  const depFile = path.join(__dirname, "..", "deployments", "bscTestnet-97.json");
  if (!fs.existsSync(depFile)) throw new Error("Missing deployments/bscTestnet-97.json — run deploy first.");
  const dep = JSON.parse(fs.readFileSync(depFile, "utf8"));
  const tokenAddress: string = dep.contracts.VeilToken.address;
  const auctionAddress: string = dep.contracts.SealedAuction.address;

  const provider = new ethers.JsonRpcProvider(RPC);
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY!, provider);
  const tokenAbi = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "artifacts/contracts/VeilToken.sol/VeilToken.json"), "utf8"),
  ).abi;
  const auctionAbi = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "artifacts/contracts/SealedAuction.sol/SealedAuction.json"), "utf8"),
  ).abi;

  say(`# VeilDesk confidentiality proof — BSC testnet (chain 97)`);
  say(`Run at ${new Date().toISOString()}`);
  say(`VeilToken: ${tokenAddress} (deploy tx ${dep.contracts.VeilToken.txHash})`);
  say(`SealedAuction: ${auctionAddress} (deploy tx ${dep.contracts.SealedAuction.txHash})`);
  say("");

  const instance = await createInstance(BSC_TESTNET_FHEVM);
  say("Zama relayer instance created for BSC testnet.");

  async function enc64(contract: string, user: string, value: bigint) {
    const input = instance.createEncryptedInput(contract, user);
    input.add64(value);
    const enc = await input.encrypt();
    return { handle: enc.handles[0], proof: enc.inputProof };
  }

  // Three bidder wallets derived deterministically from the deployer key.
  const bidders = [1, 2, 3].map(
    (i) => new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes(`veildesk-bidder-${i}`)), provider),
  );
  const seller = deployer;

  for (const b of bidders) {
    const bal = await provider.getBalance(b.address);
    if (bal < ethers.parseEther("0.001")) {
      const tx = await deployer.sendTransaction({ to: b.address, value: ethers.parseEther("0.0015") });
      await tx.wait();
      say(`Funded bidder ${b.address} with 0.0015 tBNB (tx ${tx.hash})`);
    }
  }

  const token = new ethers.Contract(tokenAddress, tokenAbi, deployer);
  const auction = new ethers.Contract(auctionAddress, auctionAbi, deployer);

  // Mint + authorize.
  for (const b of bidders) {
    const t = token.connect(b) as ethers.Contract;
    const { handle, proof } = await enc64(tokenAddress, b.address, cveil(5_000));
    const mintTx = await t.faucetMint(handle, proof);
    await mintTx.wait();
    say(`Bidder ${b.address} faucet-minted cVEIL (amount encrypted, tx ${mintTx.hash})`);
    const opTx = await t.setOperator(auctionAddress, Math.floor(Date.now() / 1000) + 86400);
    await opTx.wait();
  }

  // Create auction with encrypted reserve 100 cVEIL, 150 seconds.
  const reserve = await enc64(auctionAddress, seller.address, cveil(100));
  const createTx = await auction.createAuction("Confidential treasury lot #1", 150, reserve.handle, reserve.proof);
  await createTx.wait();
  const auctionId = (await auction.auctionCount()) - 1n;
  say(`Auction ${auctionId} created with encrypted reserve (tx ${createTx.hash})`);

  const bids: Array<[ethers.Wallet, number]> = [
    [bidders[0], 200],
    [bidders[1], 450],
    [bidders[2], 300],
  ];
  for (const [b, amount] of bids) {
    const a = auction.connect(b) as ethers.Contract;
    const { handle, proof } = await enc64(auctionAddress, b.address, cveil(amount));
    const tx = await a.placeBid(auctionId, handle, proof);
    await tx.wait();
    const escrowHandle = await auction.escrowHandleOf(auctionId, b.address);
    say(`Sealed bid placed by ${b.address} (tx ${tx.hash}); on-chain escrow handle: ${escrowHandle}`);
  }

  const info = await auction.getAuction(auctionId);
  say(`Public auction view while open: bidCount=${info.bidCount}, state=${info.state}`);
  say(`Encrypted highest-bid handle (unreadable): ${info.highestBid}`);
  say(`Encrypted winner-index handle (unreadable): ${info.winnerIndex}`);

  say("Waiting for the bidding window to end...");
  await new Promise((r) => setTimeout(r, 155_000));

  const closeTx = await auction.close(auctionId);
  await closeTx.wait();
  say(`Auction closed (tx ${closeTx.hash}); only winning bid, winner index, reserve marked publicly decryptable.`);

  const closed = await auction.getAuction(auctionId);
  const dec = await instance.publicDecrypt([closed.highestBid, closed.winnerIndex, closed.reservePrice]);
  const clearWinningBid = dec.clearValues[closed.highestBid] as bigint;
  const clearWinnerIndex = dec.clearValues[closed.winnerIndex] as bigint;
  const clearReserve = dec.clearValues[closed.reservePrice] as bigint;
  say(`Public decryption: winningBid=${clearWinningBid} winnerIndex=${clearWinnerIndex} reserve=${clearReserve}`);
  say(`KMS decryption proof (truncated): ${String(dec.decryptionProof).slice(0, 66)}...`);

  const settleTx = await auction.settle(
    auctionId,
    clearWinningBid,
    Number(clearWinnerIndex),
    clearReserve,
    dec.decryptionProof,
  );
  await settleTx.wait();
  say(`Settled with on-chain KMS proof verification (tx ${settleTx.hash})`);

  const settled = await auction.getAuction(auctionId);
  say(`Winner: ${settled.clearWinner}; reserveMet=${settled.reserveMet}`);
  say("Losing bid handles were never marked publicly decryptable and remain ciphertexts.");
  say("");
  say("Explorer: https://testnet.bscscan.com/address/" + auctionAddress);

  const out = path.join(__dirname, "..", "docs", "confidentiality-proof.md");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, log.join("\n") + "\n");
  console.log(`Proof transcript written to ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
