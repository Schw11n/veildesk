import { expect } from "chai";
import { AclError, MockFhe } from "../src/mockFhe";
import { AUCTION_CONTRACT, FAUCET_CAP, SealedAuctionSimulator } from "../src/simulator";

// Mocha globals (no @types/mocha in this repo; declared locally).
declare const describe: (name: string, fn: () => void) => void;
declare const it: (name: string, fn: () => void | Promise<void>) => void;

const SELLER = "seller";
const ALICE = "alice";
const BOB = "bob";
const CAROL = "carol";
const STRANGER = "stranger";

function setup(): SealedAuctionSimulator {
  const sim = new SealedAuctionSimulator(0);
  for (const who of [ALICE, BOB, CAROL]) {
    sim.faucetMint(who, 10_000n);
    sim.setOperator(who, AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);
  }
  return sim;
}

/** Create an auction ending at t=100, run bids, close and settle. */
function runAuction(
  sim: SealedAuctionSimulator,
  reserve: bigint,
  bids: Array<{ bidder: string; amount: bigint }>
) {
  const id = sim.createAuction(SELLER, "Test lot", 100, reserve);
  for (const bid of bids) {
    sim.placeBid(id, bid.bidder, bid.amount);
  }
  sim.setNow(100);
  sim.close(id);
  return { id, settlement: sim.settle(id) };
}

describe("mockFhe: ACL enforcement", () => {
  it("publicDecrypt throws for handles never made public", () => {
    const fhe = new MockFhe();
    const handle = fhe.encrypt(42n);
    expect(() => fhe.publicDecrypt(handle)).to.throw(AclError);
  });

  it("userDecrypt throws without an ACL grant and succeeds with one", () => {
    const fhe = new MockFhe();
    const handle = fhe.encrypt(42n);
    expect(() => fhe.userDecrypt(handle, STRANGER)).to.throw(AclError);
    fhe.allow(handle, ALICE);
    expect(fhe.userDecrypt(handle, ALICE)).to.equal(42n);
    expect(() => fhe.userDecrypt(handle, BOB)).to.throw(AclError);
  });

  it("operation results start with an empty ACL (re-grant required)", () => {
    const fhe = new MockFhe();
    const a = fhe.encrypt(10n);
    const b = fhe.encrypt(5n);
    fhe.allow(a, ALICE);
    const sum = fhe.add(a, b);
    expect(() => fhe.userDecrypt(sum, ALICE)).to.throw(AclError);
    fhe.allow(sum, ALICE);
    expect(fhe.userDecrypt(sum, ALICE)).to.equal(15n);
  });

  it("gt/select compute on handles without revealing values", () => {
    const fhe = new MockFhe();
    const big = fhe.encrypt(100n);
    const small = fhe.encrypt(3n);
    const picked = fhe.select(fhe.gt(big, small), big, small);
    fhe.makePubliclyDecryptable(picked);
    expect(fhe.publicDecrypt(picked)).to.equal(100n);
    // The inputs themselves remain private.
    expect(() => fhe.publicDecrypt(big)).to.throw(AclError);
  });

  it("handles are opaque random hex, unique per encryption", () => {
    const fhe = new MockFhe();
    const h1 = fhe.encrypt(7n);
    const h2 = fhe.encrypt(7n);
    expect(h1).to.match(/^0x[0-9a-f]{64}$/);
    expect(h1).to.not.equal(h2);
  });
});

describe("simulator: ranking, ties, cumulative escrow", () => {
  it("highest bid wins; seller is paid; losers are refunded in full", () => {
    const sim = setup();
    const { settlement } = runAuction(sim, 100n, [
      { bidder: ALICE, amount: 500n },
      { bidder: BOB, amount: 300n },
    ]);
    expect(settlement.winner).to.equal(ALICE);
    expect(settlement.winningBid).to.equal(500n);
    expect(settlement.reserveMet).to.equal(true);
    expect(sim.balanceOf(SELLER)).to.equal(500n);
    expect(sim.balanceOf(ALICE)).to.equal(10_000n - 500n);
    expect(sim.balanceOf(BOB)).to.equal(10_000n); // fully refunded
  });

  it("ties keep the earlier bidder (strict gt)", () => {
    const sim = setup();
    const { settlement } = runAuction(sim, 100n, [
      { bidder: ALICE, amount: 500n },
      { bidder: BOB, amount: 500n },
    ]);
    expect(settlement.winner).to.equal(ALICE);
    expect(settlement.winningBid).to.equal(500n);
    expect(sim.balanceOf(BOB)).to.equal(10_000n);
  });

  it("a later bidder wins a tie only by strictly beating it", () => {
    const sim = setup();
    const { settlement } = runAuction(sim, 100n, [
      { bidder: ALICE, amount: 500n },
      { bidder: BOB, amount: 500n },
      { bidder: BOB, amount: 1n }, // cumulative 501 > 500
    ]);
    expect(settlement.winner).to.equal(BOB);
    expect(settlement.winningBid).to.equal(501n);
    expect(sim.balanceOf(ALICE)).to.equal(10_000n);
    expect(sim.balanceOf(BOB)).to.equal(10_000n - 501n);
  });

  it("bids are cumulative: top-ups add to the ranking bid", () => {
    const sim = setup();
    const { settlement } = runAuction(sim, 100n, [
      { bidder: BOB, amount: 500n },
      { bidder: ALICE, amount: 300n },
      { bidder: ALICE, amount: 300n }, // total 600 > 500
    ]);
    expect(settlement.winner).to.equal(ALICE);
    expect(settlement.winningBid).to.equal(600n);
    expect(sim.balanceOf(SELLER)).to.equal(600n);
  });

  it("effective bid is min(bid, balance): overbidding escrows only the balance", () => {
    const sim = new SealedAuctionSimulator(0);
    sim.faucetMint(ALICE, 200n);
    sim.faucetMint(BOB, 10_000n);
    sim.setOperator(ALICE, AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);
    sim.setOperator(BOB, AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);

    const { settlement } = runAuction(sim, 100n, [
      { bidder: ALICE, amount: 500n }, // only 200 available -> effective 200
      { bidder: BOB, amount: 300n },
    ]);
    expect(settlement.winner).to.equal(BOB);
    expect(settlement.winningBid).to.equal(300n);
    expect(sim.balanceOf(ALICE)).to.equal(200n); // her 200 escrow refunded
    expect(sim.balanceOf(SELLER)).to.equal(300n);
  });

  it("a zero bid never wins, even against a zero reserve", () => {
    const sim = setup();
    const { settlement } = runAuction(sim, 0n, [{ bidder: ALICE, amount: 0n }]);
    // gt(0, 0) is false, so winnerIndex stays 0 and reserveMet is false,
    // exactly as in SealedAuction.settle.
    expect(settlement.winner).to.equal(null);
    expect(settlement.reserveMet).to.equal(false);
    expect(sim.balanceOf(SELLER)).to.equal(0n);
  });
});

describe("simulator: reserve and settlement", () => {
  it("reserve not met: everyone refunded, seller paid nothing", () => {
    const sim = setup();
    const { settlement } = runAuction(sim, 500n, [
      { bidder: ALICE, amount: 400n },
      { bidder: BOB, amount: 300n },
    ]);
    expect(settlement.winner).to.equal(null);
    expect(settlement.reserveMet).to.equal(false);
    expect(settlement.winningBid).to.equal(400n); // still publicly revealed
    expect(settlement.reserve).to.equal(500n);
    expect(sim.balanceOf(SELLER)).to.equal(0n);
    expect(sim.balanceOf(ALICE)).to.equal(10_000n);
    expect(sim.balanceOf(BOB)).to.equal(10_000n);
  });

  it("winning bid exactly at the reserve meets it", () => {
    const sim = setup();
    const { settlement } = runAuction(sim, 500n, [{ bidder: ALICE, amount: 500n }]);
    expect(settlement.reserveMet).to.equal(true);
    expect(settlement.winner).to.equal(ALICE);
    expect(sim.balanceOf(SELLER)).to.equal(500n);
  });

  it("no bids: settles with no winner and no payments", () => {
    const sim = setup();
    const { settlement } = runAuction(sim, 100n, []);
    expect(settlement.winner).to.equal(null);
    expect(settlement.winningBid).to.equal(0n);
    expect(settlement.reserveMet).to.equal(false);
    expect(sim.balanceOf(SELLER)).to.equal(0n);
  });

  it("faucet mints are capped at FAUCET_CAP", () => {
    const sim = new SealedAuctionSimulator(0);
    sim.faucetMint(ALICE, FAUCET_CAP + 5_000n);
    expect(sim.balanceOf(ALICE)).to.equal(FAUCET_CAP);
  });
});

describe("simulator: lifecycle guards", () => {
  it("close before the deadline throws; bids at/after it throw", () => {
    const sim = setup();
    const id = sim.createAuction(SELLER, "Test lot", 100, 100n);
    expect(() => sim.close(id)).to.throw(/BiddingStillOpen/);
    sim.setNow(100);
    expect(() => sim.placeBid(id, ALICE, 10n)).to.throw(/BiddingEnded/);
  });

  it("settle before close throws; double settle throws", () => {
    const sim = setup();
    const id = sim.createAuction(SELLER, "Test lot", 100, 100n);
    expect(() => sim.settle(id)).to.throw(/AuctionNotClosed/);
    sim.setNow(100);
    sim.close(id);
    sim.settle(id);
    expect(() => sim.settle(id)).to.throw(/AuctionNotClosed/);
  });

  it("seller cannot bid; bidding without operator approval throws", () => {
    const sim = setup();
    const id = sim.createAuction(SELLER, "Test lot", 100, 100n);
    sim.setOperator(SELLER, AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);
    expect(() => sim.placeBid(id, SELLER, 10n)).to.throw(/SellerCannotBid/);
    expect(() => sim.placeBid(id, STRANGER, 10n)).to.throw(/NotOperator/);
  });

  it("cancel: seller only, and only before any bid", () => {
    const sim = setup();
    const id = sim.createAuction(SELLER, "Test lot", 100, 100n);
    expect(() => sim.cancel(id, ALICE)).to.throw(/NotSeller/);
    sim.placeBid(id, ALICE, 10n);
    expect(() => sim.cancel(id, SELLER)).to.throw(/HasBids/);

    const id2 = sim.createAuction(SELLER, "Empty lot", 100, 100n);
    sim.cancel(id2, SELLER);
    expect(sim.getAuctionView(id2).state).to.equal("Cancelled");
  });

  it("enforces the 64-bidder cap", () => {
    const sim = new SealedAuctionSimulator(0);
    const id = sim.createAuction(SELLER, "Crowded lot", 100, 1n);
    for (let i = 0; i < 64; i++) {
      const who = `bidder-${i}`;
      sim.faucetMint(who, 100n);
      sim.setOperator(who, AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);
      sim.placeBid(id, who, 10n);
    }
    sim.faucetMint("bidder-64", 100n);
    sim.setOperator("bidder-64", AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);
    expect(() => sim.placeBid(id, "bidder-64", 10n)).to.throw(/TooManyBidders/);
  });
});

describe("simulator: privacy rules", () => {
  it("before close, nothing is publicly decryptable", () => {
    const sim = setup();
    const id = sim.createAuction(SELLER, "Test lot", 100, 100n);
    sim.placeBid(id, ALICE, 500n);
    sim.placeBid(id, BOB, 300n);
    expect(() => sim.fhe.publicDecrypt(sim.highestBidHandleOf(id))).to.throw(AclError);
    expect(() => sim.fhe.publicDecrypt(sim.winnerIndexHandleOf(id))).to.throw(AclError);
    expect(() => sim.fhe.publicDecrypt(sim.reserveHandleOf(id))).to.throw(AclError);
  });

  it("close reveals ONLY winner, winning bid and reserve", () => {
    const sim = setup();
    const id = sim.createAuction(SELLER, "Test lot", 100, 100n);
    sim.placeBid(id, ALICE, 500n);
    sim.placeBid(id, BOB, 300n);
    sim.setNow(100);
    sim.close(id);

    expect(sim.fhe.publicDecrypt(sim.highestBidHandleOf(id))).to.equal(500n);
    expect(sim.fhe.publicDecrypt(sim.winnerIndexHandleOf(id))).to.equal(1n); // Alice, 1-based
    expect(sim.fhe.publicDecrypt(sim.reserveHandleOf(id))).to.equal(100n);

    // Loser escrow stays encrypted forever...
    expect(() => sim.fhe.publicDecrypt(sim.escrowHandleOf(id, BOB))).to.throw(AclError);
    // ...and so does the winner's escrow handle (only the separate
    // highest-bid handle was revealed).
    expect(() => sim.fhe.publicDecrypt(sim.escrowHandleOf(id, ALICE))).to.throw(AclError);
  });

  it("no bidder can decrypt another's escrow or balance (ACL throws)", () => {
    const sim = setup();
    const id = sim.createAuction(SELLER, "Test lot", 100, 100n);
    sim.placeBid(id, ALICE, 500n);
    sim.placeBid(id, BOB, 300n);

    const bobEscrow = sim.escrowHandleOf(id, BOB);
    expect(() => sim.fhe.userDecrypt(bobEscrow, ALICE)).to.throw(AclError);
    expect(() => sim.fhe.userDecrypt(bobEscrow, STRANGER)).to.throw(AclError);
    // Even Bob cannot decrypt his escrow handle: only the auction
    // contract holds ACL, mirroring FHE.allowThis in SealedAuction.
    expect(() => sim.fhe.userDecrypt(bobEscrow, BOB)).to.throw(AclError);
    expect(sim.fhe.userDecrypt(bobEscrow, AUCTION_CONTRACT)).to.equal(300n);

    // Balances: owner-only.
    expect(() => sim.fhe.userDecrypt(sim.balanceHandleOf(BOB), ALICE)).to.throw(AclError);
    expect(sim.fhe.userDecrypt(sim.balanceHandleOf(BOB), BOB)).to.equal(10_000n - 300n);
  });

  it("public views expose metadata and handles only, never amounts", () => {
    const sim = setup();
    const id = sim.createAuction(SELLER, "Test lot", 100, 100n);
    sim.placeBid(id, ALICE, 500n);
    const view = sim.getAuctionView(id);
    expect(Object.keys(view).sort()).to.deep.equal([
      "bidCount",
      "endTime",
      "id",
      "itemLabel",
      "seller",
      "state",
    ]);
    expect(view.bidCount).to.equal(1);
    expect(view.state).to.equal("Open");
    expect(sim.getBidders(id)).to.deep.equal([ALICE]);
  });
});
