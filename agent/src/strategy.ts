/**
 * Pure bidding strategy for the VeilDesk autonomous desk.
 *
 * `decide` is a deterministic pure function: same inputs, same decision,
 * no I/O, no clocks, no randomness. The desk (agent.ts) supplies the
 * public AuctionView and its own local state; the strategy never sees a
 * rival amount, because on chain there is none to see — bids, balances
 * and the current leader are FHE ciphertexts.
 *
 * Ladder design (sealed first-price, cumulative escrow):
 *  1. Opening bid: 60% of maxPrice, capped by the budget. Shading the
 *     open keeps surplus if competition is thin, while cumulative escrow
 *     means later top-ups only ever add — an early bid is never wasted.
 *  2. Ladder top-ups: when the public bidCount rises above the count
 *     observed at the desk's last bid (a new rival entered — the only
 *     competition signal the chain reveals), raise the total escrow by
 *     incrementBps of the current escrow, up to the cap.
 *  3. Snipe: inside the final snipeWindowSec seconds, go straight to
 *     the cap. Rivals cannot react to a bid they cannot see, and a late
 *     full bid minimises the window for counter-bids; ties keep the
 *     earlier bidder, so the snipe amount must be the full cap, not a
 *     marginal raise, whenever budget allows.
 *
 * Hard invariants (unit-tested):
 *  - targetTotal never exceeds maxPrice and never exceeds budget;
 *  - amount = targetTotal - ownEscrow is never negative;
 *  - no bid is produced when the auction is not Open, the deadline has
 *    passed, the cap is reached, the budget is exhausted, or the
 *    top-up allowance (maxTopUps) is used up.
 */

import { AgentDecision, AuctionView, OwnState, Strategy } from "./types";

/** Opening-bid fraction of maxPrice: 60%. */
export const OPENING_FRACTION_NUM = 60n;
export const OPENING_FRACTION_DEN = 100n;

function stop(reason: AgentDecision["reason"], ownEscrow: bigint): AgentDecision {
  return { action: "stop", amount: 0n, targetTotal: ownEscrow, reason };
}

function hold(reason: AgentDecision["reason"], ownEscrow: bigint): AgentDecision {
  return { action: "hold", amount: 0n, targetTotal: ownEscrow, reason };
}

function bid(
  action: "placeBid" | "topUp",
  reason: AgentDecision["reason"],
  ownEscrow: bigint,
  targetTotal: bigint
): AgentDecision {
  return { action, amount: targetTotal - ownEscrow, targetTotal, reason };
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** The most the desk may ever escrow on this auction: min(maxPrice, budget). */
export function strategyCap(strategy: Strategy): bigint {
  return minBig(strategy.maxPrice, strategy.budget);
}

/** Opening target: 60% of maxPrice, capped, at least 1 base unit if cap >= 1. */
export function openingTarget(strategy: Strategy): bigint {
  const cap = strategyCap(strategy);
  if (cap <= 0n) {
    return 0n;
  }
  const sixtyPercent = (strategy.maxPrice * OPENING_FRACTION_NUM) / OPENING_FRACTION_DEN;
  const target = minBig(sixtyPercent, cap);
  return target > 0n ? target : 1n;
}

/**
 * Decide the desk's next action for one auction.
 *
 * @param strategy desk configuration (caps, ladder step, snipe window)
 * @param view     public auction metadata only (no amounts exist)
 * @param own      the desk's own escrow / budget / timing state
 */
export function decide(strategy: Strategy, view: AuctionView, own: OwnState): AgentDecision {
  const ownEscrow = own.ownEscrow;

  // --- validation -----------------------------------------------------
  if (
    strategy.maxPrice < 0n ||
    strategy.budget < 0n ||
    strategy.incrementBps < 0 ||
    strategy.snipeWindowSec < 0 ||
    strategy.maxTopUps < 0 ||
    ownEscrow < 0n ||
    own.budgetRemaining < 0n ||
    own.topUpsUsed < 0
  ) {
    return stop("invalid-strategy", ownEscrow);
  }

  // --- stop conditions --------------------------------------------------
  if (view.state !== "Open") {
    return stop("auction-not-open", ownEscrow);
  }
  const timeLeftSec = view.endTime - own.nowSec;
  if (timeLeftSec <= 0) {
    return stop("bidding-ended", ownEscrow);
  }

  // The binding cap: valuation ceiling, total budget, and what the
  // remaining budget can still fund on top of the existing escrow.
  const cap = minBig(strategyCap(strategy), ownEscrow + own.budgetRemaining);
  if (cap <= 0n) {
    return stop("budget-exhausted", ownEscrow);
  }
  if (ownEscrow >= cap) {
    return stop("at-cap", ownEscrow);
  }

  const hasBid = own.bidCountAtLastBid !== null;
  const inSnipeWindow = timeLeftSec <= strategy.snipeWindowSec;

  // --- opening bid ------------------------------------------------------
  if (!hasBid) {
    if (inSnipeWindow) {
      return bid("placeBid", "snipe", ownEscrow, cap);
    }
    const target = minBig(openingTarget(strategy), cap);
    if (target <= ownEscrow) {
      return hold("at-cap", ownEscrow);
    }
    return bid("placeBid", "opening-bid", ownEscrow, target);
  }

  // --- top-ups ------------------------------------------------------------
  if (own.topUpsUsed >= strategy.maxTopUps) {
    return stop("top-ups-exhausted", ownEscrow);
  }

  if (inSnipeWindow) {
    return bid("topUp", "snipe", ownEscrow, cap);
  }

  // A previous bid escrowed nothing effective (e.g. balance was short at
  // the time): re-enter at the opening target rather than laddering from 0.
  if (ownEscrow === 0n) {
    const target = minBig(openingTarget(strategy), cap);
    if (target <= 0n) {
      return hold("budget-exhausted", ownEscrow);
    }
    return bid("topUp", "ladder-top-up", ownEscrow, target);
  }

  // Ladder only on observed new rival activity. The chain reveals the
  // distinct-bidder count and BidPlaced events, never amounts, so a
  // rising bidCount is the desk's sole competition signal.
  const lastCount = own.bidCountAtLastBid as number;
  if (view.bidCount <= lastCount) {
    return hold("no-new-activity", ownEscrow);
  }

  if (strategy.incrementBps === 0) {
    return hold("zero-increment", ownEscrow);
  }

  // ceil(ownEscrow * bps / 10000), at least 1 base unit when bps > 0.
  let increment = (ownEscrow * BigInt(strategy.incrementBps) + 9999n) / 10000n;
  if (increment <= 0n) {
    increment = 1n;
  }
  const target = minBig(ownEscrow + increment, cap);
  if (target <= ownEscrow) {
    return hold("at-cap", ownEscrow);
  }
  return bid("topUp", "ladder-top-up", ownEscrow, target);
}
