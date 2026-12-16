/**
 * Seeded backtest for the VeilDesk agent desk.
 *
 * Each scenario runs a full sealed auction in the simulator:
 *  - the desk bids with a given strategy: its cap maxPrice is its
 *    valuation shaded by maxPriceFraction (default 0.9 — standard
 *    first-price shading, so wins retain surplus), and its budget is
 *    valuation x budgetFactor,
 *  - N rival bidders each hold a random valuation and place one sealed
 *    bid (valuation shaded by a random factor) at a random time; bids
 *    and the desk cap are quantized to a 5-cVEIL lot grid so exact
 *    ties occur at a realistic frequency and exercise the tie rule,
 *  - the desk polls every tick and reacts with ladder top-ups / snipe,
 *  - the auction closes and settles under the mock FHE rules.
 *
 * All randomness comes from a seeded RNG (mulberry32), so a given
 * --seed reproduces the exact same report. The harness knows rival
 * plaintext bids only because it generated them; the desk itself only
 * ever sees public metadata, exactly as on chain.
 *
 * Reported: win rate, average price paid vs valuation, surplus,
 * budget violations (must be 0 — the strategy cap makes them
 * impossible, and the backtest proves it empirically), tie outcomes
 * (equal top bids keep the earlier bidder), and reserve misses.
 *
 * CLI: npx ts-node agent/src/backtest.ts --scenarios 200 --seed 42
 */

import { AgentDesk, SimulatorAdapter } from "./agent";
import { AUCTION_CONTRACT, SealedAuctionSimulator } from "./simulator";
import { Strategy, formatCveil } from "./types";

// --------------------------------------------------------------------
// Seeded RNG (mulberry32)
// --------------------------------------------------------------------

export type Rng = () => number;

/** Deterministic PRNG: same seed -> same sequence, on every platform. */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: Rng, min: number, maxInclusive: number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

function randRange(rng: Rng, min: number, max: number): number {
  return min + rng() * (max - min);
}

// --------------------------------------------------------------------
// Scenario model
// --------------------------------------------------------------------

export interface BacktestOptions {
  scenarios?: number;
  seed?: number;
  /** Rival count range per scenario (inclusive). */
  minRivals?: number;
  maxRivals?: number;
  /** Auction length in simulated seconds. */
  durationSec?: number;
  /** Desk poll tick in simulated seconds. */
  tickSec?: number;
  /** Desk ladder step, basis points. */
  incrementBps?: number;
  /** Desk snipe window, seconds before the deadline. */
  snipeWindowSec?: number;
  /** Desk top-up allowance. */
  maxTopUps?: number;
  /** Budget as a multiple of the desk's valuation (1 = budget == value). */
  budgetFactor?: number;
  /** Desk cap maxPrice as a fraction of its valuation (first-price shading). */
  maxPriceFraction?: number;
  /** Valuation range in whole cVEIL (quantized, so ties can occur). */
  minValuationCveil?: number;
  maxValuationCveil?: number;
  /** Seller reserve range in whole cVEIL, independent of valuations. */
  minReserveCveil?: number;
  maxReserveCveil?: number;
}

export interface ScenarioOutcome {
  index: number;
  agentValuation: bigint;
  agentMaxPrice: bigint;
  agentBudget: bigint;
  agentFinalEscrow: bigint;
  maxRivalBid: bigint;
  rivalCount: number;
  reserve: bigint;
  agentWon: boolean;
  pricePaid: bigint;
  reserveMet: boolean;
  /** Top bids tied at the winning amount. */
  tie: boolean;
  /** Agent escrow exceeded min(maxPrice, budget). Must never happen. */
  budgetViolation: boolean;
}

export interface BacktestReport {
  scenarios: number;
  seed: number;
  wins: number;
  winRate: number;
  /** Average price paid across wins, base units. */
  avgPricePaid: bigint;
  /** Average pricePaid / valuation across wins (<= 1 by construction). */
  avgPriceVsValuation: number;
  /** Average (valuation - pricePaid) across wins, base units. */
  avgSurplus: bigint;
  budgetViolations: number;
  ties: { total: number; agentWon: number; agentLost: number };
  reserveNotMet: number;
  outcomes: ScenarioOutcome[];
}

const CVEIL_UNIT = 1_000_000n;

async function runScenario(rng: Rng, index: number, opts: Required<BacktestOptions>): Promise<ScenarioOutcome> {
  const sim = new SealedAuctionSimulator(0);
  const seller = "seller";
  const deskAddress = "agent-desk";

  // Desk valuation and strategy. The desk shades its cap below its
  // valuation (first-price auctions reward shading: bidding full value
  // wins often but keeps zero surplus); budget may bind tighter still.
  const agentValuationCveil = randInt(rng, opts.minValuationCveil, opts.maxValuationCveil);
  const agentValuation = BigInt(agentValuationCveil) * CVEIL_UNIT;
  // Cap on the 5-cVEIL lot grid (see rival bids below).
  const agentMaxPrice =
    BigInt(Math.floor(Math.floor(agentValuationCveil * opts.maxPriceFraction) / 5) * 5) * CVEIL_UNIT;
  const agentBudget = BigInt(Math.floor(Number(agentValuation) * opts.budgetFactor));
  const strategy: Strategy = {
    maxPrice: agentMaxPrice,
    budget: agentBudget,
    incrementBps: opts.incrementBps,
    pollIntervalMs: opts.tickSec * 1000,
    snipeWindowSec: opts.snipeWindowSec,
    maxTopUps: opts.maxTopUps,
  };

  // The seller's reserve is independent of bidder valuations, so some
  // scenarios end in no sale (reserve above every bid).
  const reserveCveil = randInt(rng, opts.minReserveCveil, opts.maxReserveCveil);
  const reserve = BigInt(Math.floor(reserveCveil / 5) * 5) * CVEIL_UNIT;

  // Rivals: random valuations, shaded one-shot bids at random times.
  const rivalCount = randInt(rng, opts.minRivals, opts.maxRivals);
  interface RivalPlan {
    address: string;
    bid: bigint;
    atSec: number;
    placed: boolean;
  }
  const rivals: RivalPlan[] = [];
  for (let i = 0; i < rivalCount; i++) {
    const valuationCveil = randInt(rng, opts.minValuationCveil, opts.maxValuationCveil);
    const shade = randRange(rng, 0.8, 1.0);
    // Quantize to the 5-cVEIL lot grid: exact ties with the desk's cap
    // occur at a realistic frequency, exercising the strict-gt tie rule.
    const bid = BigInt(Math.floor(Math.floor(valuationCveil * shade) / 5) * 5) * CVEIL_UNIT;
    rivals.push({
      address: `rival-${i}`,
      bid,
      atSec: randInt(rng, 0, opts.durationSec - opts.tickSec),
      placed: false,
    });
  }

  // Fund everyone. The desk is minted well above its budget so the
  // STRATEGY cap — not the balance — is what binds; budget violations
  // would then be strategy bugs, which is what we are testing for.
  sim.faucetMint(deskAddress, agentValuation * 3n + CVEIL_UNIT);
  for (const rival of rivals) {
    sim.faucetMint(rival.address, rival.bid + CVEIL_UNIT);
    sim.setOperator(rival.address, AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);
  }

  const auctionId = sim.createAuction(seller, `Backtest lot ${index}`, opts.durationSec, reserve);
  const adapter = new SimulatorAdapter(sim, deskAddress);
  adapter.ensureOperator();
  const desk = new AgentDesk(adapter, strategy);
  desk.watch(auctionId);

  for (let t = 0; t < opts.durationSec; t += opts.tickSec) {
    sim.setNow(t);
    for (const rival of rivals) {
      if (!rival.placed && rival.atSec <= t) {
        rival.placed = true;
        if (rival.bid > 0n) {
          sim.placeBid(auctionId, rival.address, rival.bid);
        }
      }
    }
    await desk.pollOnce();
  }

  sim.setNow(opts.durationSec);
  sim.close(auctionId);
  const settlement = sim.settle(auctionId);

  const agentFinalEscrow = await adapter.getOwnEscrow(auctionId);
  const maxRivalBid = rivals.reduce((max, r) => (r.bid > max ? r.bid : max), 0n);
  const agentWon = settlement.winner === deskAddress;
  const pricePaid = agentWon ? settlement.winningBid : 0n;

  // Tie: desk and best rival finished at the same positive amount.
  // Settlement already applied strict-gt ranking, so agentWon tells us
  // who reached that amount first (the earlier bidder keeps the tie).
  const tie = agentFinalEscrow > 0n && agentFinalEscrow === maxRivalBid;

  const cap = strategy.maxPrice < strategy.budget ? strategy.maxPrice : strategy.budget;
  const budgetViolation = agentFinalEscrow > cap || pricePaid > cap;

  return {
    index,
    agentValuation,
    agentMaxPrice,
    agentBudget,
    agentFinalEscrow,
    maxRivalBid,
    rivalCount,
    reserve,
    agentWon,
    pricePaid,
    reserveMet: settlement.reserveMet,
    tie,
    budgetViolation,
  };
}

// --------------------------------------------------------------------
// Runner + report
// --------------------------------------------------------------------

function withDefaults(options: BacktestOptions): Required<BacktestOptions> {
  return {
    scenarios: options.scenarios ?? 200,
    seed: options.seed ?? 42,
    minRivals: options.minRivals ?? 2,
    maxRivals: options.maxRivals ?? 5,
    durationSec: options.durationSec ?? 120,
    tickSec: options.tickSec ?? 5,
    incrementBps: options.incrementBps ?? 500,
    snipeWindowSec: options.snipeWindowSec ?? 15,
    maxTopUps: options.maxTopUps ?? 6,
    budgetFactor: options.budgetFactor ?? 1.0,
    maxPriceFraction: options.maxPriceFraction ?? 0.9,
    minValuationCveil: options.minValuationCveil ?? 100,
    maxValuationCveil: options.maxValuationCveil ?? 1000,
    minReserveCveil: options.minReserveCveil ?? 50,
    maxReserveCveil: options.maxReserveCveil ?? 950,
  };
}

export async function runBacktest(options: BacktestOptions = {}): Promise<BacktestReport> {
  const opts = withDefaults(options);
  const rng = createRng(opts.seed);

  const outcomes: ScenarioOutcome[] = [];
  for (let i = 0; i < opts.scenarios; i++) {
    outcomes.push(await runScenario(rng, i, opts));
  }

  const wins = outcomes.filter((o) => o.agentWon);
  const avgPricePaid =
    wins.length > 0 ? wins.reduce((sum, o) => sum + o.pricePaid, 0n) / BigInt(wins.length) : 0n;
  const avgSurplus =
    wins.length > 0
      ? wins.reduce((sum, o) => sum + (o.agentValuation - o.pricePaid), 0n) / BigInt(wins.length)
      : 0n;
  const avgPriceVsValuation =
    wins.length > 0
      ? wins.reduce((sum, o) => sum + Number(o.pricePaid) / Number(o.agentValuation), 0) / wins.length
      : 0;

  const tieOutcomes = outcomes.filter((o) => o.tie);

  return {
    scenarios: opts.scenarios,
    seed: opts.seed,
    wins: wins.length,
    winRate: opts.scenarios > 0 ? wins.length / opts.scenarios : 0,
    avgPricePaid,
    avgPriceVsValuation,
    avgSurplus,
    budgetViolations: outcomes.filter((o) => o.budgetViolation).length,
    ties: {
      total: tieOutcomes.length,
      agentWon: tieOutcomes.filter((o) => o.agentWon).length,
      agentLost: tieOutcomes.filter((o) => !o.agentWon).length,
    },
    reserveNotMet: outcomes.filter((o) => !o.reserveMet).length,
    outcomes,
  };
}

/** Compact human-readable summary table. */
export function formatReport(report: BacktestReport): string {
  const lines: string[] = [];
  lines.push("VeilDesk backtest");
  lines.push("-----------------");
  lines.push(`scenarios          ${report.scenarios} (seed ${report.seed})`);
  lines.push(`wins               ${report.wins} (${(report.winRate * 100).toFixed(1)}%)`);
  lines.push(`avg price paid     ${formatCveil(report.avgPricePaid)} cVEIL (wins only)`);
  lines.push(`avg price/value    ${report.avgPriceVsValuation.toFixed(3)}`);
  lines.push(`avg surplus        ${formatCveil(report.avgSurplus)} cVEIL (wins only)`);
  lines.push(`budget violations  ${report.budgetViolations}`);
  lines.push(
    `ties               ${report.ties.total} (desk won ${report.ties.agentWon}, lost ${report.ties.agentLost})`
  );
  lines.push(`reserve not met    ${report.reserveNotMet}`);
  return lines.join("\n");
}

// --------------------------------------------------------------------
// CLI
// --------------------------------------------------------------------

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args.set(token.slice(2), next);
        i++;
      }
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const report = await runBacktest({
    scenarios: Number(args.get("scenarios") ?? 200),
    seed: Number(args.get("seed") ?? 42),
    incrementBps: args.has("increment-bps") ? Number(args.get("increment-bps")) : undefined,
    snipeWindowSec: args.has("snipe-window") ? Number(args.get("snipe-window")) : undefined,
    maxTopUps: args.has("max-top-ups") ? Number(args.get("max-top-ups")) : undefined,
    budgetFactor: args.has("budget-factor") ? Number(args.get("budget-factor")) : undefined,
    maxPriceFraction: args.has("max-price-fraction") ? Number(args.get("max-price-fraction")) : undefined,
    minRivals: args.has("min-rivals") ? Number(args.get("min-rivals")) : undefined,
    maxRivals: args.has("max-rivals") ? Number(args.get("max-rivals")) : undefined,
  });
  console.log(formatReport(report));
  if (report.budgetViolations > 0) {
    console.error("FAIL: budget violations detected");
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
