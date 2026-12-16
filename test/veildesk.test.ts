import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { Signer } from "ethers";

// Contracts are used through the Hardhat ethers v6 dynamic API.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type VeilToken = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SealedAuction = any;

const E6 = 10n ** 6n; // cVEIL has 6 decimals
const cveil = (n: number) => BigInt(n) * E6;

async function increaseTime(seconds: number) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

async function deployAll() {
  const [admin, seller, alice, bob, carol, auditor] = await ethers.getSigners();
  const VeilTokenFactory = await ethers.getContractFactory("VeilToken");
  const token = (await VeilTokenFactory.deploy()) as unknown as VeilToken;
  await token.waitForDeployment();
  const AuctionFactory = await ethers.getContractFactory("SealedAuction");
  const auction = (await AuctionFactory.deploy(await token.getAddress())) as unknown as SealedAuction;
  await auction.waitForDeployment();
  return { admin, seller, alice, bob, carol, auditor, token, auction };
}

async function enc64(contractAddr: string, userAddr: string, value: bigint) {
  const input = fhevm.createEncryptedInput(contractAddr, userAddr);
  input.add64(value);
  const enc = await input.encrypt();
  return { handle: enc.handles[0], proof: enc.inputProof };
}

async function mint(token: VeilToken, user: Signer, amount: bigint) {
  const { handle, proof } = await enc64(await token.getAddress(), await user.getAddress(), amount);
  const tx = await token.connect(user).faucetMint(handle, proof);
  await tx.wait();
}

async function balanceOf(token: VeilToken, user: Signer): Promise<bigint> {
  const handle = await token.confidentialBalanceOf(await user.getAddress());
  if (handle === ethers.ZeroHash) return 0n; // never-initialized balance
  return fhevm.userDecryptEuint(FhevmType.euint64, handle, await token.getAddress(), user);
}

async function authorizeAuction(token: VeilToken, auction: SealedAuction, user: Signer) {
  const until = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 3600;
  const tx = await token.connect(user).setOperator(await auction.getAddress(), until);
  await tx.wait();
}

async function createAuction(auction: SealedAuction, seller: Signer, reserve: bigint, duration = 600) {
  const { handle, proof } = await enc64(await auction.getAddress(), await seller.getAddress(), reserve);
  const tx = await auction.connect(seller).createAuction("Confidential treasury lot", duration, handle, proof);
  await tx.wait();
  return (await auction.auctionCount()) - 1n;
}

async function bid(auction: SealedAuction, bidder: Signer, auctionId: bigint, amount: bigint) {
  const { handle, proof } = await enc64(await auction.getAddress(), await bidder.getAddress(), amount);
  const tx = await auction.connect(bidder).placeBid(auctionId, handle, proof);
  await tx.wait();
}

async function closeAndDecrypt(auction: SealedAuction, auctionId: bigint) {
  const tx = await auction.close(auctionId);
  await tx.wait();
  const info = await auction.getAuction(auctionId);
  const res = await fhevm.publicDecrypt([info.highestBid, info.winnerIndex, info.reservePrice]);
  const clearWinningBid = res.clearValues[info.highestBid] as bigint;
  const clearWinnerIndex = res.clearValues[info.winnerIndex] as bigint;
  const clearReserve = res.clearValues[info.reservePrice] as bigint;
  return { clearWinningBid, clearWinnerIndex, clearReserve, decryptionProof: res.decryptionProof };
}

describe("VeilToken (cVEIL)", function () {
  it("mints an encrypted faucet amount decryptable only by the owner", async function () {
    const { alice, token } = await deployAll();
    await mint(token, alice, cveil(500));
    expect(await balanceOf(token, alice)).to.equal(cveil(500));
  });

  it("enforces the faucet cap homomorphically", async function () {
    const { alice, token } = await deployAll();
    await mint(token, alice, cveil(50_000)); // above the 10,000 cap
    expect(await balanceOf(token, alice)).to.equal(cveil(10_000));
  });

  it("enforces the faucet cooldown", async function () {
    const { alice, token } = await deployAll();
    await mint(token, alice, cveil(10));
    const { handle, proof } = await enc64(await token.getAddress(), await alice.getAddress(), cveil(10));
    await expect(token.connect(alice).faucetMint(handle, proof)).to.be.revertedWithCustomError(
      token,
      "FaucetCooldown",
    );
  });

  it("transfers encrypted amounts between accounts", async function () {
    const { alice, bob, token } = await deployAll();
    await mint(token, alice, cveil(1_000));
    const { handle, proof } = await enc64(await token.getAddress(), await alice.getAddress(), cveil(250));
    await (await token.connect(alice).confidentialTransfer(await bob.getAddress(), handle, proof)).wait();
    expect(await balanceOf(token, alice)).to.equal(cveil(750));
    expect(await balanceOf(token, bob)).to.equal(cveil(250));
  });

  it("moves only the available balance (min) without reverting when insufficient", async function () {
    const { alice, bob, token } = await deployAll();
    await mint(token, alice, cveil(100));
    const { handle, proof } = await enc64(await token.getAddress(), await alice.getAddress(), cveil(500));
    await (await token.connect(alice).confidentialTransfer(await bob.getAddress(), handle, proof)).wait();
    expect(await balanceOf(token, alice)).to.equal(0n);
    expect(await balanceOf(token, bob)).to.equal(cveil(100));
  });

  it("rejects operator transfers without an operator grant", async function () {
    const { alice, bob, carol, token } = await deployAll();
    await mint(token, alice, cveil(100));
    const { handle, proof } = await enc64(await token.getAddress(), await bob.getAddress(), cveil(10));
    await expect(
      token.connect(bob).confidentialTransferFrom(await alice.getAddress(), await carol.getAddress(), handle, proof),
    ).to.be.revertedWithCustomError(token, "NotOperator");
  });

  it("lets an authorized operator move funds", async function () {
    const { alice, bob, carol, token } = await deployAll();
    await mint(token, alice, cveil(100));
    const until = Math.floor(Date.now() / 1000) + 3600;
    await (await token.connect(alice).setOperator(await bob.getAddress(), until)).wait();
    const { handle, proof } = await enc64(await token.getAddress(), await bob.getAddress(), cveil(40));
    await (
      await token
        .connect(bob)
        .confidentialTransferFrom(await alice.getAddress(), await carol.getAddress(), handle, proof)
    ).wait();
    expect(await balanceOf(token, alice)).to.equal(cveil(60));
    expect(await balanceOf(token, carol)).to.equal(cveil(40));
  });

  it("blocks balance decryption by third parties without a grant", async function () {
    const { alice, bob, token } = await deployAll();
    await mint(token, alice, cveil(123));
    const handle = await token.confidentialBalanceOf(await alice.getAddress());
    await expect(
      fhevm.userDecryptEuint(FhevmType.euint64, handle, await token.getAddress(), bob),
    ).to.be.rejected;
  });

  it("supports selective disclosure: owner grants an auditor balance view", async function () {
    const { alice, auditor, token } = await deployAll();
    await mint(token, alice, cveil(777));
    await (await token.connect(alice).grantBalanceView(await auditor.getAddress())).wait();
    const handle = await token.confidentialBalanceOf(await alice.getAddress());
    const seen = await fhevm.userDecryptEuint(FhevmType.euint64, handle, await token.getAddress(), auditor);
    expect(seen).to.equal(cveil(777));
  });

  it("grants aggregate-only auditor view of total supply (admin only)", async function () {
    const { admin, alice, bob, auditor, token } = await deployAll();
    await mint(token, alice, cveil(300));
    await mint(token, bob, cveil(200));
    await expect(token.connect(alice).grantAggregateView(await auditor.getAddress())).to.be.revertedWithCustomError(
      token,
      "NotAdmin",
    );
    await (await token.connect(admin).grantAggregateView(await auditor.getAddress())).wait();
    const supplyHandle = await token.confidentialTotalSupply();
    const supply = await fhevm.userDecryptEuint(FhevmType.euint64, supplyHandle, await token.getAddress(), auditor);
    expect(supply).to.equal(cveil(500));
    // The aggregate grant does not unlock individual balances.
    const aliceHandle = await token.confidentialBalanceOf(await alice.getAddress());
    await expect(
      fhevm.userDecryptEuint(FhevmType.euint64, aliceHandle, await token.getAddress(), auditor),
    ).to.be.rejected;
  });
});

describe("SealedAuction", function () {
  async function setup() {
    const ctx = await deployAll();
    for (const u of [ctx.alice, ctx.bob, ctx.carol]) {
      await mint(ctx.token, u, cveil(5_000));
      await authorizeAuction(ctx.token, ctx.auction, u);
    }
    return ctx;
  }

  it("runs a full lifecycle: 3 sealed bids, winner-only decryption, settlement", async function () {
    const { seller, alice, bob, carol, token, auction } = await setup();
    const id = await createAuction(auction, seller, cveil(100));

    await bid(auction, alice, id, cveil(200));
    await bid(auction, bob, id, cveil(450));
    await bid(auction, carol, id, cveil(300));

    const info = await auction.getAuction(id);
    expect(info.bidCount).to.equal(3);
    expect(info.state).to.equal(0); // Open

    // Winner handles are not publicly decryptable before close.
    await expect(fhevm.publicDecrypt([info.highestBid])).to.be.rejected;

    await increaseTime(601);
    const { clearWinningBid, clearWinnerIndex, clearReserve, decryptionProof } = await closeAndDecrypt(auction, id);
    expect(clearWinningBid).to.equal(cveil(450));
    expect(clearWinnerIndex).to.equal(2n); // bob
    expect(clearReserve).to.equal(cveil(100));

    // Losing bids stay encrypted: their escrow handles are not publicly decryptable.
    const aliceEscrow = await auction.escrowHandleOf(id, await alice.getAddress());
    await expect(fhevm.publicDecrypt([aliceEscrow])).to.be.rejected;

    await (await auction.settle(id, clearWinningBid, Number(clearWinnerIndex), clearReserve, decryptionProof)).wait();

    const settled = await auction.getAuction(id);
    expect(settled.state).to.equal(2); // Settled
    expect(settled.clearWinner).to.equal(await bob.getAddress());
    expect(settled.reserveMet).to.equal(true);

    expect(await balanceOf(token, seller)).to.equal(cveil(450));
    expect(await balanceOf(token, bob)).to.equal(cveil(5_000 - 450));
    expect(await balanceOf(token, alice)).to.equal(cveil(5_000)); // refunded
    expect(await balanceOf(token, carol)).to.equal(cveil(5_000)); // refunded
  });

  it("keeps the earlier bidder on an exact tie", async function () {
    const { seller, alice, bob, token, auction } = await setup();
    const id = await createAuction(auction, seller, cveil(50));
    await bid(auction, alice, id, cveil(300));
    await bid(auction, bob, id, cveil(300));
    await increaseTime(601);
    const { clearWinningBid, clearWinnerIndex, clearReserve, decryptionProof } = await closeAndDecrypt(auction, id);
    expect(clearWinnerIndex).to.equal(1n); // alice, the earlier bidder
    await (await auction.settle(id, clearWinningBid, Number(clearWinnerIndex), clearReserve, decryptionProof)).wait();
    expect(await balanceOf(token, seller)).to.equal(cveil(300));
    expect(await balanceOf(token, bob)).to.equal(cveil(5_000));
  });

  it("supports cumulative top-up bids that overtake the leader", async function () {
    const { seller, alice, bob, token, auction } = await setup();
    const id = await createAuction(auction, seller, cveil(50));
    await bid(auction, alice, id, cveil(100));
    await bid(auction, bob, id, cveil(300));
    await bid(auction, alice, id, cveil(250)); // alice total = 350
    await increaseTime(601);
    const { clearWinningBid, clearWinnerIndex, clearReserve, decryptionProof } = await closeAndDecrypt(auction, id);
    expect(clearWinningBid).to.equal(cveil(350));
    expect(clearWinnerIndex).to.equal(1n);
    await (await auction.settle(id, clearWinningBid, Number(clearWinnerIndex), clearReserve, decryptionProof)).wait();
    expect(await balanceOf(token, seller)).to.equal(cveil(350));
    expect(await balanceOf(token, alice)).to.equal(cveil(5_000 - 350));
    expect(await balanceOf(token, bob)).to.equal(cveil(5_000));
  });

  it("refunds everyone when the reserve is not met", async function () {
    const { seller, alice, bob, token, auction } = await setup();
    const id = await createAuction(auction, seller, cveil(1_000));
    await bid(auction, alice, id, cveil(200));
    await bid(auction, bob, id, cveil(300));
    await increaseTime(601);
    const { clearWinningBid, clearWinnerIndex, clearReserve, decryptionProof } = await closeAndDecrypt(auction, id);
    await (await auction.settle(id, clearWinningBid, Number(clearWinnerIndex), clearReserve, decryptionProof)).wait();
    const settled = await auction.getAuction(id);
    expect(settled.reserveMet).to.equal(false);
    expect(await balanceOf(token, seller)).to.equal(0n);
    expect(await balanceOf(token, alice)).to.equal(cveil(5_000));
    expect(await balanceOf(token, bob)).to.equal(cveil(5_000));
  });

  it("caps the effective bid at the bidder's encrypted balance", async function () {
    const { seller, alice, bob, token, auction } = await setup();
    // Carol only holds 80 cVEIL but bids 500: her effective bid is 80.
    const id = await createAuction(auction, seller, cveil(10));
    await bid(auction, alice, id, cveil(100));
    const { carol } = await ethers.getSigners().then((s) => ({ carol: s[4] }));
    // Drain carol to 80 by transferring 4920 to alice.
    const { handle, proof } = await enc64(await token.getAddress(), await carol.getAddress(), cveil(4_920));
    await (await token.connect(carol).confidentialTransfer(await alice.getAddress(), handle, proof)).wait();
    await bid(auction, carol, id, cveil(500));
    await increaseTime(601);
    const { clearWinningBid, clearWinnerIndex } = await closeAndDecrypt(auction, id);
    expect(clearWinningBid).to.equal(cveil(100)); // alice still wins
    expect(clearWinnerIndex).to.equal(1n);
    expect(bob).to.not.equal(undefined);
  });

  it("rejects bids after the deadline and after close", async function () {
    const { seller, alice, auction } = await setup();
    const id = await createAuction(auction, seller, cveil(10), 120);
    await increaseTime(121);
    const { handle, proof } = await enc64(await auction.getAddress(), await alice.getAddress(), cveil(50));
    await expect(auction.connect(alice).placeBid(id, handle, proof)).to.be.revertedWithCustomError(
      auction,
      "BiddingEnded",
    );
    await (await auction.close(id)).wait();
    const enc2 = await enc64(await auction.getAddress(), await alice.getAddress(), cveil(50));
    await expect(auction.connect(alice).placeBid(id, enc2.handle, enc2.proof)).to.be.revertedWithCustomError(
      auction,
      "AuctionNotOpen",
    );
  });

  it("rejects seller self-bidding and early close", async function () {
    const { seller, alice, token, auction } = await setup();
    await mint(token, seller, cveil(100));
    await authorizeAuction(token, auction, seller);
    const id = await createAuction(auction, seller, cveil(10));
    const { handle, proof } = await enc64(await auction.getAddress(), await seller.getAddress(), cveil(50));
    await expect(auction.connect(seller).placeBid(id, handle, proof)).to.be.revertedWithCustomError(
      auction,
      "SellerCannotBid",
    );
    await expect(auction.close(id)).to.be.revertedWithCustomError(auction, "BiddingStillOpen");
    expect(alice).to.not.equal(undefined);
  });

  it("settles an auction with no bids", async function () {
    const { seller, token, auction } = await setup();
    const id = await createAuction(auction, seller, cveil(10));
    await increaseTime(601);
    const { clearWinningBid, clearWinnerIndex, clearReserve, decryptionProof } = await closeAndDecrypt(auction, id);
    expect(clearWinnerIndex).to.equal(0n);
    await (await auction.settle(id, clearWinningBid, Number(clearWinnerIndex), clearReserve, decryptionProof)).wait();
    const settled = await auction.getAuction(id);
    expect(settled.reserveMet).to.equal(false);
    expect(await balanceOf(token, seller)).to.equal(0n);
  });

  it("rejects settlement with a forged decryption proof", async function () {
    const { seller, alice, auction } = await setup();
    const id = await createAuction(auction, seller, cveil(10));
    await bid(auction, alice, id, cveil(100));
    await increaseTime(601);
    const { clearReserve, decryptionProof } = await closeAndDecrypt(auction, id);
    // Lie about the winning bid: proof must not verify.
    await expect(auction.settle(id, cveil(999), 1, clearReserve, decryptionProof)).to.be.reverted;
  });

  it("allows seller cancel only before any bid", async function () {
    const { seller, alice, auction } = await setup();
    const id = await createAuction(auction, seller, cveil(10));
    await (await auction.connect(seller).cancel(id)).wait();
    expect((await auction.getAuction(id)).state).to.equal(3); // Cancelled

    const id2 = await createAuction(auction, seller, cveil(10));
    await bid(auction, alice, id2, cveil(50));
    await expect(auction.connect(seller).cancel(id2)).to.be.revertedWithCustomError(auction, "HasBids");
  });
});
