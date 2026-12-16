// VeilDesk end-to-end BSC testnet confidentiality proof (SDK v2).
// Same flow as scripts/e2e-testnet.ts but on @zama-fhe/sdk (the legacy
// relayer-sdk's input-proof polling fails against the BSC testnet relayer).
// Flow: fund 3 bidder wallets (faucet tBNB only) -> faucet-mint cVEIL ->
// create sealed auction (encrypted reserve) -> 3 sealed bids -> close ->
// public decryption of winner only -> settle with KMS proof -> verify.
// Logs tx hashes + ciphertext handles into docs/confidentiality-proof.md.
import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import * as dotenv from "dotenv";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { ZamaSDK } from "@zama-fhe/sdk";
import { node } from "@zama-fhe/sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, "..", ".env") });

const RPC = process.env.BSC_TESTNET_RPC_URL ?? "https://data-seed-prebsc-1-s1.bnbchain.org:8545";
const E6 = 10n ** 6n;
const cveil = (n) => BigInt(n) * E6;

const log = [];
function say(line) {
  console.log(line);
  log.push(line);
}

async function main() {
  const depFile = path.join(here, "..", "deployments", "bscTestnet-97.json");
  if (!fs.existsSync(depFile)) throw new Error("Missing deployments/bscTestnet-97.json — run deploy first.");
  const dep = JSON.parse(fs.readFileSync(depFile, "utf8"));
  const tokenAddress = dep.contracts.VeilToken.address;
  const auctionAddress = dep.contracts.SealedAuction.address;

  const provider = new ethers.JsonRpcProvider(RPC);
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  const tokenAbi = JSON.parse(
    fs.readFileSync(path.join(here, "..", "artifacts/contracts/VeilToken.sol/VeilToken.json"), "utf8"),
  ).abi;
  const auctionAbi = JSON.parse(
    fs.readFileSync(path.join(here, "..", "artifacts/contracts/SealedAuction.sol/SealedAuction.json"), "utf8"),
  ).abi;

  say(`# VeilDesk confidentiality proof — BSC testnet (chain 97)`);
  say(`Run at ${new Date().toISOString()}`);
  say(`VeilToken: ${tokenAddress} (deploy tx ${dep.contracts.VeilToken.txHash})`);
  say(`SealedAuction: ${auctionAddress} (deploy tx ${dep.contracts.SealedAuction.txHash})`);
  say("");

  const config = createConfig({
    chains: [{ ...bscTestnet, network: RPC }],
    signer: deployer,
    relayers: { [bscTestnet.id]: node() },
  });
  const sdk = new ZamaSDK(config);
  say("Zama SDK instance created for BSC testnet (@zama-fhe/sdk, node relayer).");

  async function enc64(contract, user, value) {
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const t0 = Date.now();
        const { encryptedValues, inputProof } = await sdk.encrypt({
          values: [{ value, type: "euint64" }],
          contractAddress: contract,
          userAddress: user,
        });
        say(`  encrypted euint64 for ${user.slice(0, 10)}… in ${((Date.now() - t0) / 1000).toFixed(1)}s (attempt ${attempt})`);
        return { handle: encryptedValues[0], proof: inputProof };
      } catch (err) {
        lastErr = err;
        say(`  encrypt attempt ${attempt} failed: ${err?.message ?? err}; retrying`);
      }
    }
    throw lastErr;
  }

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

  async function withRetry(label, fn) {
    let lastErr;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        say(`  ${label} attempt ${attempt} failed: ${err?.shortMessage ?? err?.message ?? err}; retrying in 5s`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    throw lastErr;
  }

  for (const b of bidders) {
    const t = token.connect(b);
    const { handle, proof } = await enc64(tokenAddress, b.address, cveil(5_000));
    const mintTx = await withRetry(`faucetMint ${b.address.slice(0, 10)}`, async () => {
      const tx = await t.faucetMint(handle, proof);
      await tx.wait();
      return tx;
    });
    say(`Bidder ${b.address} faucet-minted cVEIL (amount encrypted, tx ${mintTx.hash})`);
    await withRetry(`setOperator ${b.address.slice(0, 10)}`, async () => {
      const tx = await t.setOperator(auctionAddress, Math.floor(Date.now() / 1000) + 86400);
      await tx.wait();
      return tx;
    });
  }

  const reserve = await enc64(auctionAddress, seller.address, cveil(100));
  const createTx = await withRetry("createAuction", async () => {
    const tx = await auction.createAuction("Confidential treasury lot #1", 150, reserve.handle, reserve.proof);
    await tx.wait();
    return tx;
  });
  const auctionId = (await auction.auctionCount()) - 1n;
  say(`Auction ${auctionId} created with encrypted reserve (tx ${createTx.hash})`);

  const bids = [
    [bidders[0], 200],
    [bidders[1], 450],
    [bidders[2], 300],
  ];
  for (const [b, amount] of bids) {
    const a = auction.connect(b);
    const { handle, proof } = await enc64(auctionAddress, b.address, cveil(amount));
    const tx = await withRetry(`placeBid ${b.address.slice(0, 10)}`, async () => {
      const t2 = await a.placeBid(auctionId, handle, proof);
      await t2.wait();
      return t2;
    });
    const escrowHandle = await auction.escrowHandleOf(auctionId, b.address);
    say(`Sealed bid placed by ${b.address} (tx ${tx.hash}); on-chain escrow handle: ${escrowHandle}`);
  }

  const info = await auction.getAuction(auctionId);
  say(`Public auction view while open: bidCount=${info.bidCount}, state=${info.state}`);
  say(`Encrypted highest-bid handle (unreadable): ${info.highestBid}`);
  say(`Encrypted winner-index handle (unreadable): ${info.winnerIndex}`);

  say("Waiting for the bidding window to end...");
  await new Promise((r) => setTimeout(r, 155_000));

  const closeTx = await withRetry("close", async () => {
    const tx = await auction.close(auctionId);
    await tx.wait();
    return tx;
  });
  say(`Auction closed (tx ${closeTx.hash}); only winning bid, winner index, reserve marked publicly decryptable.`);

  const closed = await auction.getAuction(auctionId);
  say("Requesting public decryption of winner values from relayer...");
  let dec;
  for (let attempt = 1; attempt <= 3 && !dec; attempt++) {
    try {
      const t0 = Date.now();
      dec = await sdk.decryption.decryptPublicValues([closed.highestBid, closed.winnerIndex, closed.reservePrice]);
      say(`  public decryption done in ${((Date.now() - t0) / 1000).toFixed(1)}s (attempt ${attempt})`);
    } catch (err) {
      say(`  decrypt attempt ${attempt} failed: ${err?.message ?? err}; retrying`);
      if (attempt === 3) throw err;
    }
  }
  const clearWinningBid = dec.clearValues[closed.highestBid];
  const clearWinnerIndex = dec.clearValues[closed.winnerIndex];
  const clearReserve = dec.clearValues[closed.reservePrice];
  say(`Public decryption: winningBid=${clearWinningBid} winnerIndex=${clearWinnerIndex} reserve=${clearReserve}`);
  say(`KMS decryption proof (truncated): ${String(dec.decryptionProof).slice(0, 66)}...`);

  const settleTx = await withRetry("settle", async () => {
    const tx = await auction.settle(
      auctionId,
      clearWinningBid,
      Number(clearWinnerIndex),
      clearReserve,
      dec.decryptionProof,
    );
    await tx.wait();
    return tx;
  });
  say(`Settled with on-chain KMS proof verification (tx ${settleTx.hash})`);

  const settled = await auction.getAuction(auctionId);
  say(`Winner: ${settled.clearWinner}; reserveMet=${settled.reserveMet}`);
  say("Losing bid handles were never marked publicly decryptable and remain ciphertexts.");
  say("");
  say("Explorer: https://testnet.bscscan.com/address/" + auctionAddress);

  const out = path.join(here, "..", "docs", "confidentiality-proof.md");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, log.join("\n") + "\n");
  console.log(`Proof transcript written to ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
