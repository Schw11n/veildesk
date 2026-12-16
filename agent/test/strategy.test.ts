import { expect } from "chai";
import { decide, openingTarget, strategyCap } from "../src/strategy";
import { AuctionView, OwnState, Strategy } from "../src/types";

// Mocha globals (no @types/mocha in this repo; declared locally).
declare const describe: (name: string, fn: () => void) => void;
declare const it: (name: string, fn: () => void | Promise<void>) => void;

const BASE_STRATEGY: Strategy = {
  maxPrice: 1000n,
  budget: 1000n,
  incrementBps: 500, // 5%
  pollIntervalMs: 1000,
  snipeWindowSec: 15,
  maxTopUps: 6,
};

function view(overrides: Partial<AuctionView> = {}): AuctionView {
  return {
    id: 0,
    itemLabel: "Test lot",
    seller: "seller",
    endTime: 1000,
    bidCount: 0,
    state: "Open",
    ...overrides,
  };
}

function own(overrides: Partial<OwnState> = {}): OwnState {
  return {
    ownEscrow: 0n,
    budgetRemaining: 1000n,
    topUpsUsed: 0,
    bidCountAtLastBid: null,
    nowSec: 900, // 100s left: outside the 15s snipe window
    ...overrides,
  };
}

describe("strategy: opening bid", () => {
  it("opens at 60% of maxPrice", () => {
    const d = decide(BASE_STRATEGY, view(), own());
    expect(d.action).to.equal("placeBid");
    expect(d.reason).to.equal("opening-bid");
    expect(d.amount).to.equal(600n);
    expect(d.targetTotal).to.equal(600n);
  });

  it("caps the opening bid by budget", () => {
    const strategy = { ...BASE_STRATEGY, budget: 500n };
    const d = decide(strategy, view(), own({ budgetRemaining: 500n }));
    expect(d.action).to.equal("placeBid");
    expect(d.targetTotal).to.equal(500n);
  });

  it("caps the opening bid by remaining budget", () => {
    const d = decide(BASE_STRATEGY, view(), own({ budgetRemaining: 250n }));
    expect(d.targetTotal).to.equal(250n);
  });

  it("openingTarget / strategyCap helpers agree with decide", () => {
    expect(strategyCap(BASE_STRATEGY)).to.equal(1000n);
    expect(openingTarget(BASE_STRATEGY)).to.equal(600n);
    expect(strategyCap({ ...BASE_STRATEGY, budget: 400n })).to.equal(400n);
    expect(openingTarget({ ...BASE_STRATEGY, budget: 400n })).to.equal(400n);
  });

  it("handles tiny maxPrice values (never bids 0, never over cap)", () => {
    const strategy = { ...BASE_STRATEGY, maxPrice: 1n, budget: 1n };
    const d = decide(strategy, view(), own({ budgetRemaining: 1n }));
    expect(d.action).to.equal("placeBid");
    expect(d.amount).to.equal(1n);
    expect(d.targetTotal).to.equal(1n);
  });
});

describe("strategy: ladder progression", () => {
  it("tops up by incrementBps (ceil) on new rival activity", () => {
    // 600 -> +5% = 630
    let d = decide(
      BASE_STRATEGY,
      view({ bidCount: 2 }),
      own({ ownEscrow: 600n, budgetRemaining: 400n, bidCountAtLastBid: 1 })
    );
    expect(d.action).to.equal("topUp");
    expect(d.reason).to.equal("ladder-top-up");
    expect(d.amount).to.equal(30n);
    expect(d.targetTotal).to.equal(630n);

    // 630 -> +ceil(31.5) = 662
    d = decide(
      BASE_STRATEGY,
      view({ bidCount: 3 }),
      own({ ownEscrow: 630n, budgetRemaining: 370n, topUpsUsed: 1, bidCountAtLastBid: 2 })
    );
    expect(d.amount).to.equal(32n);
    expect(d.targetTotal).to.equal(662n);
  });

  it("holds when no new rival activity is observed", () => {
    const d = decide(
      BASE_STRATEGY,
      view({ bidCount: 1 }),
      own({ ownEscrow: 600n, budgetRemaining: 400n, bidCountAtLastBid: 1 })
    );
    expect(d.action).to.equal("hold");
    expect(d.reason).to.equal("no-new-activity");
    expect(d.amount).to.equal(0n);
  });

  it("clamps the ladder step at the cap", () => {
    const d = decide(
      BASE_STRATEGY,
      view({ bidCount: 4 }),
      own({ ownEscrow: 990n, budgetRemaining: 10n, topUpsUsed: 2, bidCountAtLastBid: 3 })
    );
    expect(d.action).to.equal("topUp");
    expect(d.targetTotal).to.equal(1000n);
    expect(d.amount).to.equal(10n);
  });

  it("re-enters at the opening target if a prior bid escrowed 0", () => {
    const d = decide(
      BASE_STRATEGY,
      view({ bidCount: 2 }),
      own({ ownEscrow: 0n, budgetRemaining: 1000n, bidCountAtLastBid: 1 })
    );
    expect(d.action).to.equal("topUp");
    expect(d.targetTotal).to.equal(600n);
  });

  it("holds on a zero increment outside the snipe window", () => {
    const strategy = { ...BASE_STRATEGY, incrementBps: 0 };
    const d = decide(
      strategy,
      view({ bidCount: 2 }),
      own({ ownEscrow: 600n, budgetRemaining: 400n, bidCountAtLastBid: 1 })
    );
    expect(d.action).to.equal("hold");
    expect(d.reason).to.equal("zero-increment");
  });
});

describe("strategy: snipe behaviour", () => {
  it("snipes straight to maxPrice inside the snipe window", () => {
    const d = decide(
      BASE_STRATEGY,
      view({ bidCount: 3 }),
      own({ ownEscrow: 662n, budgetRemaining: 338n, topUpsUsed: 2, bidCountAtLastBid: 3, nowSec: 990 })
    );
    expect(d.action).to.equal("topUp");
    expect(d.reason).to.equal("snipe");
    expect(d.targetTotal).to.equal(1000n);
    expect(d.amount).to.equal(338n);
  });

  it("snipes as the opening bid when first seen inside the window", () => {
    const d = decide(BASE_STRATEGY, view(), own({ nowSec: 995 }));
    expect(d.action).to.equal("placeBid");
    expect(d.reason).to.equal("snipe");
    expect(d.targetTotal).to.equal(1000n);
  });

  it("snipe is capped by budget, not just maxPrice", () => {
    const strategy = { ...BASE_STRATEGY, budget: 700n };
    const d = decide(
      strategy,
      view({ bidCount: 2 }),
      own({ ownEscrow: 600n, budgetRemaining: 100n, bidCountAtLastBid: 2, nowSec: 990 })
    );
    expect(d.targetTotal).to.equal(700n);
    expect(d.amount).to.equal(100n);
  });

  it("does not snipe one second before the window", () => {
    const d = decide(
      BASE_STRATEGY,
      view({ bidCount: 1 }),
      own({ ownEscrow: 600n, budgetRemaining: 400n, bidCountAtLastBid: 1, nowSec: 984 })
    );
    // 16s left, window is 15s: ladder rules apply, no new activity -> hold.
    expect(d.action).to.equal("hold");
    expect(d.reason).to.equal("no-new-activity");
  });
});

describe("strategy: stop conditions", () => {
  it("stops when the auction is not Open", () => {
    for (const state of ["Closed", "Settled", "Cancelled"] as const) {
      const d = decide(BASE_STRATEGY, view({ state }), own());
      expect(d.action).to.equal("stop");
      expect(d.reason).to.equal("auction-not-open");
      expect(d.amount).to.equal(0n);
    }
  });

  it("stops at and after the deadline", () => {
    expect(decide(BASE_STRATEGY, view(), own({ nowSec: 1000 })).reason).to.equal("bidding-ended");
    expect(decide(BASE_STRATEGY, view(), own({ nowSec: 1001 })).action).to.equal("stop");
  });

  it("stops at the cap", () => {
    const d = decide(
      BASE_STRATEGY,
      view({ bidCount: 2 }),
      own({ ownEscrow: 1000n, budgetRemaining: 0n, bidCountAtLastBid: 1 })
    );
    expect(d.action).to.equal("stop");
    expect(d.reason).to.equal("at-cap");
  });

  it("stops when top-ups are exhausted (even in the snipe window)", () => {
    const d = decide(
      BASE_STRATEGY,
      view({ bidCount: 5 }),
      own({ ownEscrow: 700n, budgetRemaining: 300n, topUpsUsed: 6, bidCountAtLastBid: 4, nowSec: 990 })
    );
    expect(d.action).to.equal("stop");
    expect(d.reason).to.equal("top-ups-exhausted");
  });

  it("stops when the budget is exhausted", () => {
    const strategy = { ...BASE_STRATEGY, budget: 0n };
    const d = decide(strategy, view(), own({ budgetRemaining: 0n }));
    expect(d.action).to.equal("stop");
    expect(d.reason).to.equal("budget-exhausted");
  });

  it("rejects invalid strategy inputs", () => {
    const d = decide({ ...BASE_STRATEGY, incrementBps: -1 }, view(), own());
    expect(d.action).to.equal("stop");
    expect(d.reason).to.equal("invalid-strategy");
  });
});

describe("strategy: invariants", () => {
  it("never exceeds maxPrice or budget across a full ladder run", () => {
    const strategy: Strategy = { ...BASE_STRATEGY, maxPrice: 1000n, budget: 850n, maxTopUps: 50 };
    let escrow = 0n;
    let topUps = 0;
    let bidCountAtLastBid: number | null = null;
    let bidCount = 0;

    for (let round = 0; round < 100; round++) {
      bidCount += 1; // a new rival appears every round
      const d = decide(
        strategy,
        view({ bidCount, endTime: 10000 }),
        own({
          ownEscrow: escrow,
          budgetRemaining: strategy.budget - escrow,
          topUpsUsed: topUps,
          bidCountAtLastBid,
          nowSec: 900,
        })
      );
      expect(d.targetTotal <= 850n).to.equal(true); // budget binds below maxPrice
      expect(d.targetTotal <= 1000n).to.equal(true);
      expect(d.amount).to.equal(d.targetTotal - escrow);
      expect(d.amount >= 0n).to.equal(true);
      if (d.action === "placeBid" || d.action === "topUp") {
        escrow = d.targetTotal;
        if (d.action === "topUp") topUps += 1;
        bidCountAtLastBid = bidCount;
      }
      if (d.action === "stop") break;
    }
    expect(escrow).to.equal(850n); // ladder reaches the budget cap exactly
  });

  it("is deterministic: same inputs, same decision", () => {
    const args = [
      BASE_STRATEGY,
      view({ bidCount: 2 }),
      own({ ownEscrow: 600n, budgetRemaining: 400n, bidCountAtLastBid: 1 }),
    ] as const;
    const a = decide(args[0], args[1], args[2]);
    const b = decide(args[0], args[1], args[2]);
    expect(a).to.deep.equal(b);
  });

  it("AuctionView carries no amount fields (privacy by construction)", () => {
    const keys = Object.keys(view()).sort();
    expect(keys).to.deep.equal(["bidCount", "endTime", "id", "itemLabel", "seller", "state"]);
  });
});
