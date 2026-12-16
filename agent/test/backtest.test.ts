import { expect } from "chai";
import { AgentDesk, LiveAdapter, SimulatorAdapter } from "../src/agent";
import { createRng, formatReport, runBacktest } from "../src/backtest";
import { AUCTION_CONTRACT, SealedAuctionSimulator } from "../src/simulator";
import { Strategy } from "../src/types";

// Mocha globals (no @types/mocha in this repo; declared locally).
declare const describe: (name: string, fn: () => void) => void;
declare const it: (name: string, fn: () => void | Promise<void>) => void;

describe("backtest: determinism and invariants", () => {
  it("same seed reproduces the identical report", async () => {
    const a = await runBacktest({ scenarios: 40, seed: 42 });
    const b = await runBacktest({ scenarios: 40, seed: 42 });
    expect(b).to.deep.equal(a);
  });

  it("different seeds produce different scenario outcomes", async () => {
    const a = await runBacktest({ scenarios: 40, seed: 42 });
    const b = await runBacktest({ scenarios: 40, seed: 43 });
    expect(b.outcomes).to.not.deep.equal(a.outcomes);
  });

  it("zero budget violations, and price never exceeds valuation", async () => {
    const report = await runBacktest({ scenarios: 120, seed: 42 });
    expect(report.budgetViolations).to.equal(0);
    expect(report.avgPriceVsValuation).to.be.at.most(1);
    for (const outcome of report.outcomes) {
      const cap = outcome.agentMaxPrice < outcome.agentBudget
        ? outcome.agentMaxPrice
        : outcome.agentBudget;
      expect(outcome.agentFinalEscrow <= cap).to.equal(true);
      expect(outcome.pricePaid <= cap).to.equal(true);
      expect(outcome.pricePaid <= outcome.agentValuation).to.equal(true);
      if (outcome.agentWon) {
        expect(outcome.pricePaid).to.equal(outcome.agentFinalEscrow);
        expect(outcome.reserveMet).to.equal(true);
      } else {
        expect(outcome.pricePaid).to.equal(0n);
      }
    }
  });

  it("budget cap binds when budgetFactor < 1 (still zero violations)", async () => {
    const report = await runBacktest({ scenarios: 60, seed: 7, budgetFactor: 0.6 });
    expect(report.budgetViolations).to.equal(0);
    for (const outcome of report.outcomes) {
      expect(outcome.agentFinalEscrow <= outcome.agentBudget).to.equal(true);
    }
  });

  it("report aggregates are internally consistent", async () => {
    const report = await runBacktest({ scenarios: 50, seed: 99 });
    expect(report.scenarios).to.equal(50);
    expect(report.outcomes).to.have.length(50);
    expect(report.wins).to.equal(report.outcomes.filter((o) => o.agentWon).length);
    expect(report.winRate).to.be.at.least(0);
    expect(report.winRate).to.be.at.most(1);
    expect(report.ties.agentWon + report.ties.agentLost).to.equal(report.ties.total);
    const text = formatReport(report);
    expect(text).to.include("budget violations  0");
    expect(text).to.include("seed 99");
  });

  it("seeded RNG is reproducible", () => {
    const a = createRng(42);
    const b = createRng(42);
    for (let i = 0; i < 100; i++) {
      expect(a()).to.equal(b());
    }
  });
});

describe("agent desk: end-to-end on the simulator", () => {
  const strategy: Strategy = {
    maxPrice: 500n,
    budget: 500n,
    incrementBps: 500,
    pollIntervalMs: 0,
    snipeWindowSec: 15,
    maxTopUps: 6,
  };

  it("ladders on rival entry, snipes to cap, and wins", async () => {
    const sim = new SealedAuctionSimulator(0);
    sim.faucetMint("agent-desk", 1000n);
    sim.faucetMint("rival", 1000n);
    sim.setOperator("rival", AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);

    const id = sim.createAuction("seller", "Desk lot", 60, 100n);
    const adapter = new SimulatorAdapter(sim, "agent-desk");
    adapter.ensureOperator();
    const desk = new AgentDesk(adapter, strategy);
    desk.watch(id);

    // t=0: opening bid at 60% of 500 = 300.
    let entries = await desk.pollOnce();
    expect(entries[0].executed).to.equal(true);
    expect(entries[0].decision.targetTotal).to.equal(300n);

    // t=10: rival enters; desk ladders +5% -> 315.
    sim.setNow(10);
    sim.placeBid(id, "rival", 320n);
    entries = await desk.pollOnce();
    expect(entries[0].decision.reason).to.equal("ladder-top-up");
    expect(entries[0].decision.targetTotal).to.equal(315n);

    // t=20: no new activity -> hold.
    sim.setNow(20);
    entries = await desk.pollOnce();
    expect(entries[0].decision.action).to.equal("hold");

    // t=50: inside the 15s snipe window -> straight to cap 500.
    sim.setNow(50);
    entries = await desk.pollOnce();
    expect(entries[0].decision.reason).to.equal("snipe");
    expect(entries[0].decision.targetTotal).to.equal(500n);
    expect(await adapter.getOwnEscrow(id)).to.equal(500n);

    // Settle: desk wins at 500, rival refunded, desk stops polling.
    sim.setNow(60);
    sim.close(id);
    const settlement = sim.settle(id);
    expect(settlement.winner).to.equal("agent-desk");
    expect(settlement.winningBid).to.equal(500n);
    expect(sim.balanceOf("rival")).to.equal(1000n);
    expect(sim.balanceOf("agent-desk")).to.equal(500n);

    entries = await desk.pollOnce();
    expect(entries[0].decision.action).to.equal("stop");
    expect(entries[0].decision.reason).to.equal("auction-not-open");
    expect(desk.getState(id).stopped).to.equal(true);
  });

  it("desk never escrows above budget even when outbid repeatedly", async () => {
    const sim = new SealedAuctionSimulator(0);
    sim.faucetMint("agent-desk", 5000n);
    const id = sim.createAuction("seller", "Desk lot", 600, 10n);
    const adapter = new SimulatorAdapter(sim, "agent-desk");
    adapter.ensureOperator();
    const desk = new AgentDesk(adapter, { ...strategy, maxTopUps: 100 });
    desk.watch(id);

    for (let round = 0; round < 20; round++) {
      const rival = `rival-${round}`;
      sim.faucetMint(rival, 5000n);
      sim.setOperator(rival, AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);
      sim.placeBid(id, rival, 10n);
      await desk.pollOnce();
      expect((await adapter.getOwnEscrow(id)) <= 500n).to.equal(true);
    }
    expect(await adapter.getOwnEscrow(id)).to.equal(500n);
  });
});

describe("live adapter: safety guards", () => {
  it("refuses to construct without the explicit live flag", () => {
    expect(() => new LiveAdapter({ live: false })).to.throw(/--live/);
  });

  it("refuses to construct without a testnet key", () => {
    const saved = process.env.VEIL_TESTNET_PRIVATE_KEY;
    delete process.env.VEIL_TESTNET_PRIVATE_KEY;
    try {
      expect(() =>
        new LiveAdapter({
          live: true,
          tokenAddress: "0x0000000000000000000000000000000000000001",
          auctionAddress: "0x0000000000000000000000000000000000000002",
        })
      ).to.throw(/VEIL_TESTNET_PRIVATE_KEY/);
    } finally {
      if (saved !== undefined) {
        process.env.VEIL_TESTNET_PRIVATE_KEY = saved;
      }
    }
  });

  it("refuses to construct without deployed contract addresses", () => {
    const savedToken = process.env.VEIL_TOKEN_ADDRESS;
    const savedAuction = process.env.VEIL_AUCTION_ADDRESS;
    delete process.env.VEIL_TOKEN_ADDRESS;
    delete process.env.VEIL_AUCTION_ADDRESS;
    try {
      expect(() =>
        new LiveAdapter({
          live: true,
          // Well-known Hardhat test account #0 key: public, testnet-only
          // by construction here, and never funded with real assets.
          privateKey: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        })
      ).to.throw(/VEIL_TOKEN_ADDRESS/);
    } finally {
      if (savedToken !== undefined) process.env.VEIL_TOKEN_ADDRESS = savedToken;
      if (savedAuction !== undefined) process.env.VEIL_AUCTION_ADDRESS = savedAuction;
    }
  });
});
