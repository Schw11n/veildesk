import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import * as fs from "fs";
import * as path from "path";

/**
 * Local confidentiality proof run (Hardhat FHE mock environment).
 * Mirrors scripts/e2e-testnet.ts step-for-step so the exact same flow
 * that will run on BSC testnet produces an evidence transcript today:
 * ciphertext handles on chain, winner-only public decryption, KMS proof
 * verified at settlement, losing bids never decryptable.
 */

const E6 = 10n ** 6n;
const cveil = (n: number) => BigInt(n) * E6;
const log: string[] = [];
function say(line: string) {
  console.log(line);
  log.push(line);
}

async function main() {
  await fhevm.initializeCLIApi();
  const [deployer, alice, bob, carol, auditor] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("VeilToken");
  const token = await Token.deploy();
  await token.waitForDeployment();
  const Auction = await ethers.getContractFactory("SealedAuction");
  const auction = await Auction.deploy(await token.getAddress());
  await auction.waitForDeployment();

  say("# VeilDesk confidentiality proof — local FHE mock run");
  say(`Run at ${new Date().toISOString()} (Hardhat mock FHEVM; identical contract flow to BSC testnet)`);
  say(`VeilToken: ${await token.getAddress()}`);
  say(`SealedAuction: ${await auction.getAddress()}`);
  say("");

  async function enc64(contract: string, user: string, value: bigint) {
    const input = fhevm.createEncryptedInput(contract, user);
    input.add64(value);
    const enc = await input.encrypt();
    return { handle: enc.handles[0], proof: enc.inputProof };
  }

  for (const b of [alice, bob, carol]) {
    const { handle, proof } = await enc64(await token.getAddress(), b.address, cveil(5_000));
    const tx = await token.connect(b).faucetMint(handle, proof);
    await tx.wait();
    say(`Bidder ${b.address} minted cVEIL; balance handle on chain: ${await token.confidentialBalanceOf(b.address)}`);
    await (await token.connect(b).setOperator(await auction.getAddress(), Math.floor(Date.now() / 1000) + 86400)).wait();
  }

  const reserve = await enc64(await auction.getAddress(), deployer.address, cveil(100));
  const createTx = await auction.createAuction("Confidential treasury lot #1", 600, reserve.handle, reserve.proof);
  await createTx.wait();
  const id = (await auction.auctionCount()) - 1n;
  say(`Auction ${id} created (tx ${createTx.hash}); reserve stored as ciphertext handle.`);

  const bids: Array<[typeof alice, number]> = [
    [alice, 200],
    [bob, 450],
    [carol, 300],
  ];
  for (const [b, amount] of bids) {
    const { handle, proof } = await enc64(await auction.getAddress(), b.address, cveil(amount));
    const tx = await auction.connect(b).placeBid(id, handle, proof);
    await tx.wait();
    say(`Sealed bid by ${b.address} (tx ${tx.hash}); escrow handle: ${await auction.escrowHandleOf(id, b.address)}`);
  }

  const open = await auction.getAuction(id);
  say(`While open, public view shows only: bidCount=${open.bidCount}, state=${open.state}`);
  say(`Highest-bid handle (ciphertext): ${open.highestBid}`);
  say(`Winner-index handle (ciphertext): ${open.winnerIndex}`);

  let preCloseBlocked = false;
  try {
    await fhevm.publicDecrypt([open.highestBid]);
  } catch {
    preCloseBlocked = true;
  }
  say(`Public decryption before close: ${preCloseBlocked ? "BLOCKED (expected)" : "ALLOWED (unexpected!)"}`);

  await ethers.provider.send("evm_increaseTime", [601]);
  await ethers.provider.send("evm_mine", []);
  await (await auction.close(id)).wait();
  const closed = await auction.getAuction(id);
  const dec = await fhevm.publicDecrypt([closed.highestBid, closed.winnerIndex, closed.reservePrice]);
  const clearWinningBid = dec.clearValues[closed.highestBid] as bigint;
  const clearWinnerIndex = dec.clearValues[closed.winnerIndex] as bigint;
  const clearReserve = dec.clearValues[closed.reservePrice] as bigint;
  say(`After close, public decryption reveals ONLY: winningBid=${clearWinningBid} winnerIndex=${clearWinnerIndex} reserve=${clearReserve}`);

  let loserBlocked = false;
  try {
    await fhevm.publicDecrypt([await auction.escrowHandleOf(id, alice.address)]);
  } catch {
    loserBlocked = true;
  }
  say(`Losing bid (Alice) public decryption: ${loserBlocked ? "BLOCKED — stays encrypted forever (expected)" : "ALLOWED (unexpected!)"}`);

  const settleTx = await auction.settle(id, clearWinningBid, Number(clearWinnerIndex), clearReserve, dec.decryptionProof);
  await settleTx.wait();
  say(`Settled (tx ${settleTx.hash}) after on-chain FHE.checkSignatures verification of the KMS proof.`);

  async function bal(user: typeof alice) {
    const h = await token.confidentialBalanceOf(user.address);
    if (h === ethers.ZeroHash) return 0n;
    return fhevm.userDecryptEuint(FhevmType.euint64, h, await token.getAddress(), user);
  }
  say(`Seller balance after settlement: ${await bal(deployer)} (winning bid, paid as ciphertext)`);
  say(`Winner (Bob) balance: ${await bal(bob)}; losers refunded: Alice=${await bal(alice)}, Carol=${await bal(carol)}`);

  // Auditor selective disclosure demo.
  await (await token.connect(carol).grantBalanceView(auditor.address)).wait();
  const carolHandle = await token.confidentialBalanceOf(carol.address);
  const seen = await fhevm.userDecryptEuint(FhevmType.euint64, carolHandle, await token.getAddress(), auditor);
  say(`Auditor selectively disclosed Carol balance: ${seen} (only after her explicit grant)`);
  await (await token.grantAggregateView(auditor.address)).wait();
  const supply = await fhevm.userDecryptEuint(
    FhevmType.euint64,
    await token.confidentialTotalSupply(),
    await token.getAddress(),
    auditor,
  );
  say(`Auditor aggregate-only view: totalSupply=${supply} (individual balances remain locked)`);

  const out = path.join(__dirname, "..", "docs", "confidentiality-proof-local.md");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, log.join("\n") + "\n");
  console.log(`Transcript: ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
