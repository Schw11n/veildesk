/**
 * VeilDesk agent desk — shared types.
 *
 * Amount convention: every monetary amount in the agent desk is a `bigint`
 * counting cVEIL base units (VeilToken has 6 decimals, so 1 cVEIL =
 * 1_000_000n). Bigints keep strategy arithmetic exact and mirror the
 * on-chain euint64 amounts without floating-point error.
 *
 * Privacy convention: `AuctionView` carries ONLY the public metadata the
 * chain itself reveals (see SealedAuction.getAuction / events). It has no
 * amount fields on purpose: reserve prices, bid sizes, balances and the
 * current leader are FHE ciphertexts on chain and must never be modelled
 * as plaintext inputs to the strategy.
 */

/** Lifecycle states of a SealedAuction, mirroring the contract enum. */
export type AuctionState = "Open" | "Closed" | "Settled" | "Cancelled";

/**
 * Public, chain-visible metadata for one auction.
 *
 * Deliberately contains NO amounts: no reserve, no highest bid, no escrow.
 * `bidCount` is the number of distinct bidders, exactly what
 * SealedAuction.getAuction returns (bidders.length).
 */
export interface AuctionView {
  /** Auction id (index into the contract's auction array). */
  id: number;
  /** Public item label set by the seller. */
  itemLabel: string;
  /** Seller address (public on chain). */
  seller: string;
  /** Bidding deadline, unix seconds. Bids at or after this time revert. */
  endTime: number;
  /** Number of distinct bidders so far (public; sizes stay encrypted). */
  bidCount: number;
  /** Current lifecycle state. */
  state: AuctionState;
}

/**
 * Bidding strategy configuration for the autonomous desk.
 *
 * The strategy is a sealed-bid ladder with a snipe finish:
 *  - open at 60% of `maxPrice` (capped by `budget`),
 *  - top up by `incrementBps` whenever new rival activity is observed,
 *  - inside the final `snipeWindowSec` seconds, bid straight to the cap.
 * The cap is always min(maxPrice, budget): the desk never bids above its
 * valuation ceiling and never commits more than its budget, in total
 * escrow across all of its bids on one auction.
 */
export interface Strategy {
  /** Valuation ceiling: total escrow on one auction never exceeds this. */
  maxPrice: bigint;
  /** Total budget for one auction: total escrow never exceeds this. */
  budget: bigint;
  /** Ladder step size in basis points of the current escrow (500 = 5%). */
  incrementBps: number;
  /** How often the desk polls auction state, milliseconds. */
  pollIntervalMs: number;
  /** Final window (seconds before endTime) in which the desk snipes to cap. */
  snipeWindowSec: number;
  /** Maximum number of top-up bids after the opening bid. */
  maxTopUps: number;
}

/**
 * What the desk knows about its OWN position. All of this is local
 * knowledge: the desk knows what it escrowed because it placed those bids;
 * no rival amount is ever an input.
 */
export interface OwnState {
  /** Total amount the desk has escrowed on this auction so far. */
  ownEscrow: bigint;
  /** Budget still available for this auction (budget - ownEscrow, >= 0). */
  budgetRemaining: bigint;
  /** Top-up bids already placed (the opening bid does not count). */
  topUpsUsed: number;
  /**
   * AuctionView.bidCount observed right after the desk's last bid landed,
   * or null if the desk has not bid yet. A later increase means a new
   * rival entered, which is the only competition signal the chain reveals.
   */
  bidCountAtLastBid: number | null;
  /** Current time, unix seconds. */
  nowSec: number;
}

/** Why the desk decided what it decided (for logs and tests). */
export type DecisionReason =
  | "opening-bid"
  | "ladder-top-up"
  | "snipe"
  | "no-new-activity"
  | "at-cap"
  | "auction-not-open"
  | "bidding-ended"
  | "top-ups-exhausted"
  | "budget-exhausted"
  | "zero-increment"
  | "invalid-strategy";

/**
 * A strategy decision. `amount` is the INCREMENT to escrow in this call —
 * SealedAuction bids are cumulative, so the desk's ranking bid after the
 * call is `targetTotal` (= ownEscrow + amount). For hold/stop decisions
 * `amount` is 0n and `targetTotal` is the unchanged escrow.
 */
export interface AgentDecision {
  action: "placeBid" | "topUp" | "hold" | "stop";
  /** Incremental amount to escrow now (0n for hold/stop). */
  amount: bigint;
  /** Total escrow the desk will hold if this decision is executed. */
  targetTotal: bigint;
  reason: DecisionReason;
}

/** One entry in the desk's decision log. */
export interface DecisionLogEntry {
  auctionId: number;
  /** Unix seconds when the decision was made (adapter clock). */
  atSec: number;
  view: AuctionView;
  ownEscrowBefore: bigint;
  decision: AgentDecision;
  /** True when a bid transaction was actually submitted. */
  executed: boolean;
}

/** Result of settling an auction (public after settlement, as on chain). */
export interface Settlement {
  auctionId: number;
  /** Winning bidder address, or null when the reserve was not met. */
  winner: string | null;
  /** Publicly decrypted winning bid (0n when there were no bids). */
  winningBid: bigint;
  /** Publicly decrypted reserve price. */
  reserve: bigint;
  /** True iff a winner exists and winningBid >= reserve. */
  reserveMet: boolean;
}

/** Convenience: 1 cVEIL in base units (VeilToken.decimals = 6). */
export const CVEIL = 1_000_000n;

/** Parse a decimal cVEIL string like "12.5" into base units. */
export function parseCveil(text: string): bigint {
  const trimmed = text.trim();
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(trimmed);
  if (!match) {
    throw new Error(`invalid cVEIL amount: ${text}`);
  }
  const whole = BigInt(match[1]) * CVEIL;
  const frac = match[2] ? BigInt(match[2].padEnd(6, "0")) : 0n;
  return whole + frac;
}

/** Format base units as a decimal cVEIL string. */
export function formatCveil(amount: bigint): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = abs / CVEIL;
  const frac = (abs % CVEIL).toString().padStart(6, "0").replace(/0+$/, "");
  const body = frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
  return negative ? `-${body}` : body;
}
