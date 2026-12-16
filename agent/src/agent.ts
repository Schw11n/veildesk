/**
 * VeilDesk autonomous agent desk.
 *
 * AgentDesk polls public auction metadata, applies the pure strategy
 * (strategy.ts), and submits encrypted bids through a ChainAdapter.
 * The desk's decisions depend only on public metadata (bidCount,
 * endTime, state) plus its own local escrow accounting — rival bid
 * amounts do not exist in plaintext anywhere, on chain or here.
 *
 * Two adapters:
 *  - SimulatorAdapter (default): fully offline, drives the in-memory
 *    SealedAuctionSimulator. Used by tests, the backtest, and the CLI
 *    demo. No network, no keys, no funds.
 *  - LiveAdapter (skeleton): ethers v6 + Zama relayer SDK against BSC
 *    TESTNET (chain 97) only. It refuses to construct without an
 *    explicit live flag and a testnet-only key from the environment,
 *    and refuses to operate on any chain other than 97. Only testnet
 *    faucet funds are ever used; there is no mainnet path in this file.
 */

import { ethers } from "ethers";
import { AUCTION_CONTRACT, SealedAuctionSimulator } from "./simulator";
import { decide } from "./strategy";
import {
  AgentDecision,
  AuctionState,
  AuctionView,
  DecisionLogEntry,
  Strategy,
  formatCveil,
  parseCveil,
} from "./types";

// --------------------------------------------------------------------
// Chain adapter interface
// --------------------------------------------------------------------

/**
 * Everything the desk needs from a chain (real or simulated).
 * Implementations must only ever surface public metadata and the desk's
 * own escrow — there is intentionally no method to read a rival bid.
 */
export interface ChainAdapter {
  /** The desk's own address / identity. */
  readonly address: string;
  listAuctions(): Promise<AuctionView[]>;
  getAuction(auctionId: number): Promise<AuctionView>;
  /** Escrow `amount` MORE cVEIL on the auction (bids are cumulative). */
  placeBid(auctionId: number, amount: bigint): Promise<void>;
  /** The desk's own total escrow on the auction (locally known). */
  getOwnEscrow(auctionId: number): Promise<bigint>;
  nowSec(): Promise<number>;
}

// --------------------------------------------------------------------
// Simulator adapter (offline default)
// --------------------------------------------------------------------

export class SimulatorAdapter implements ChainAdapter {
  readonly address: string;
  readonly simulator: SealedAuctionSimulator;
  private readonly localEscrow = new Map<number, bigint>();

  constructor(simulator: SealedAuctionSimulator, address: string) {
    this.simulator = simulator;
    this.address = address;
  }

  /** Authorize the auction contract to escrow this desk's cVEIL. */
  ensureOperator(untilSec = Number.MAX_SAFE_INTEGER): void {
    this.simulator.setOperator(this.address, AUCTION_CONTRACT, untilSec);
  }

  async listAuctions(): Promise<AuctionView[]> {
    const views: AuctionView[] = [];
    for (let i = 0; i < this.simulator.auctionCount(); i++) {
      views.push(this.simulator.getAuctionView(i));
    }
    return views;
  }

  async getAuction(auctionId: number): Promise<AuctionView> {
    return this.simulator.getAuctionView(auctionId);
  }

  async placeBid(auctionId: number, amount: bigint): Promise<void> {
    // The desk legitimately knows its own effective escrow: it is the
    // drop in its own (owner-decryptable) balance.
    const balanceBefore = this.simulator.balanceOf(this.address);
    this.simulator.placeBid(auctionId, this.address, amount);
    const balanceAfter = this.simulator.balanceOf(this.address);
    const escrowed = balanceBefore - balanceAfter;
    this.localEscrow.set(auctionId, (this.localEscrow.get(auctionId) ?? 0n) + escrowed);
  }

  async getOwnEscrow(auctionId: number): Promise<bigint> {
    return this.localEscrow.get(auctionId) ?? 0n;
  }

  async nowSec(): Promise<number> {
    return this.simulator.nowSec();
  }
}

// --------------------------------------------------------------------
// Agent desk
// --------------------------------------------------------------------

interface AuctionDeskState {
  topUpsUsed: number;
  bidCountAtLastBid: number | null;
  bidsPlaced: number;
  stopped: boolean;
}

export interface AgentDeskOptions {
  /** Logger for decision entries; defaults to silent. */
  logger?: (entry: DecisionLogEntry) => void;
}

export class AgentDesk {
  private readonly adapter: ChainAdapter;
  private readonly strategy: Strategy;
  private readonly logger?: (entry: DecisionLogEntry) => void;
  private readonly watched = new Set<number>();
  private readonly states = new Map<number, AuctionDeskState>();
  private readonly log: DecisionLogEntry[] = [];

  constructor(adapter: ChainAdapter, strategy: Strategy, options: AgentDeskOptions = {}) {
    this.adapter = adapter;
    this.strategy = strategy;
    this.logger = options.logger;
  }

  /** Restrict polling to specific auctions (default: all listed). */
  watch(auctionId: number): void {
    this.watched.add(auctionId);
  }

  /** Snapshot of the desk's per-auction state (for tests/backtests). */
  getState(auctionId: number): Readonly<AuctionDeskState> {
    return { ...this.stateFor(auctionId) };
  }

  /** All decision log entries so far. */
  getLog(): readonly DecisionLogEntry[] {
    return this.log;
  }

  /**
   * One poll round: read each watched auction's public view, run the
   * strategy, execute any bid decision. Returns this round's entries.
   */
  async pollOnce(nowSecOverride?: number): Promise<DecisionLogEntry[]> {
    const nowSec = nowSecOverride ?? (await this.adapter.nowSec());
    const ids =
      this.watched.size > 0
        ? [...this.watched]
        : (await this.adapter.listAuctions()).map((v) => v.id);

    const entries: DecisionLogEntry[] = [];
    for (const auctionId of ids) {
      const state = this.stateFor(auctionId);
      if (state.stopped) {
        continue;
      }
      const view = await this.adapter.getAuction(auctionId);
      const ownEscrow = await this.adapter.getOwnEscrow(auctionId);
      const budgetRemaining =
        this.strategy.budget > ownEscrow ? this.strategy.budget - ownEscrow : 0n;

      const decision = decide(this.strategy, view, {
        ownEscrow,
        budgetRemaining,
        topUpsUsed: state.topUpsUsed,
        bidCountAtLastBid: state.bidCountAtLastBid,
        nowSec,
      });

      let executed = false;
      if ((decision.action === "placeBid" || decision.action === "topUp") && decision.amount > 0n) {
        await this.adapter.placeBid(auctionId, decision.amount);
        executed = true;
        state.bidsPlaced += 1;
        if (decision.action === "topUp") {
          state.topUpsUsed += 1;
        }
        // Re-read the public view so the next round can detect NEW
        // rival activity relative to the count after our bid landed.
        const fresh = await this.adapter.getAuction(auctionId);
        state.bidCountAtLastBid = fresh.bidCount;
      }
      if (decision.action === "stop") {
        state.stopped = true;
      }

      const entry: DecisionLogEntry = {
        auctionId,
        atSec: nowSec,
        view,
        ownEscrowBefore: ownEscrow,
        decision,
        executed,
      };
      this.log.push(entry);
      entries.push(entry);
      this.logger?.(entry);
    }
    return entries;
  }

  /**
   * Poll on the strategy's interval until every watched auction is
   * stopped/ended or `maxPolls` rounds have run. Intended for live or
   * real-time use; deterministic harnesses should drive pollOnce().
   */
  async run(maxPolls = Number.POSITIVE_INFINITY): Promise<readonly DecisionLogEntry[]> {
    let polls = 0;
    while (polls < maxPolls) {
      const entries = await this.pollOnce();
      polls += 1;
      const ids =
        this.watched.size > 0 ? [...this.watched] : entries.map((e) => e.auctionId);
      const allStopped = ids.every((id) => this.stateFor(id).stopped);
      if (allStopped || ids.length === 0) {
        break;
      }
      if (polls < maxPolls && this.strategy.pollIntervalMs > 0) {
        await sleep(this.strategy.pollIntervalMs);
      }
    }
    return this.log;
  }

  private stateFor(auctionId: number): AuctionDeskState {
    let state = this.states.get(auctionId);
    if (!state) {
      state = { topUpsUsed: 0, bidCountAtLastBid: null, bidsPlaced: 0, stopped: false };
      this.states.set(auctionId, state);
    }
    return state;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --------------------------------------------------------------------
// Live adapter skeleton (BSC testnet only, heavily guarded)
// --------------------------------------------------------------------

export const BSC_TESTNET_CHAIN_ID = 97n;
export const DEFAULT_BSC_TESTNET_RPC = "https://data-seed-prebsc-1-s1.binance.org:8545/";

const AUCTION_ABI = [
  "function auctionCount() view returns (uint256)",
  "function getAuction(uint256 auctionId) view returns (address seller, string itemLabel, uint64 endTime, uint8 state, uint32 bidCount, bytes32 highestBid, bytes32 winnerIndex, bytes32 reservePrice, uint64 clearWinningBid, address clearWinner, bool reserveMet)",
  "function placeBid(uint256 auctionId, bytes32 encBid, bytes inputProof)",
];
const TOKEN_ABI = [
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address owner, address operator) view returns (bool)",
];

const STATE_NAMES: AuctionState[] = ["Open", "Closed", "Settled", "Cancelled"];

export interface LiveAdapterOptions {
  /** Must be explicitly true (the CLI's --live flag). */
  live: boolean;
  rpcUrl?: string;
  tokenAddress?: string;
  auctionAddress?: string;
  /** Testnet-only throwaway key. Never a mainnet or real-funds key. */
  privateKey?: string;
}

/**
 * Live BSC-testnet adapter. SKELETON: construction and all safety
 * guards are real; bid submission follows the Zama relayer SDK flow
 * (createEncryptedInput -> add64 -> encrypt -> placeBid) and needs the
 * deployed FHEVM coprocessor addresses for chain 97 in the environment
 * (VEIL_FHEVM_*) before it can encrypt. It is never exercised by the
 * offline test suite beyond its guard behaviour.
 *
 * Safety rails:
 *  - throws unless constructed with live: true (CLI --live);
 *  - throws unless a key is supplied via VEIL_TESTNET_PRIVATE_KEY
 *    (a testnet-only throwaway key — never use a real-funds key);
 *  - throws unless VEIL_TOKEN_ADDRESS and VEIL_AUCTION_ADDRESS are set;
 *  - verifies chainId === 97 before signing anything;
 *  - only testnet faucet cVEIL / tBNB are ever spent. No mainnet path.
 */
export class LiveAdapter implements ChainAdapter {
  readonly address: string;
  private readonly provider: ethers.JsonRpcProvider;
  private readonly wallet: ethers.Wallet;
  private readonly token: ethers.Contract;
  private readonly auction: ethers.Contract;
  private readonly auctionAddress: string;
  private readonly localEscrow = new Map<number, bigint>();
  private operatorReady = false;

  constructor(options: LiveAdapterOptions) {
    if (!options.live) {
      throw new Error(
        "LiveAdapter refuses to run without the explicit --live flag. " +
          "The offline SimulatorAdapter is the default."
      );
    }
    const privateKey = options.privateKey ?? process.env.VEIL_TESTNET_PRIVATE_KEY;
    if (!privateKey) {
      throw new Error(
        "LiveAdapter requires VEIL_TESTNET_PRIVATE_KEY (a BSC-testnet-only " +
          "throwaway key funded from faucets; never a real-funds key)."
      );
    }
    const tokenAddress = options.tokenAddress ?? process.env.VEIL_TOKEN_ADDRESS;
    const auctionAddress = options.auctionAddress ?? process.env.VEIL_AUCTION_ADDRESS;
    if (!tokenAddress || !auctionAddress) {
      throw new Error(
        "LiveAdapter requires VEIL_TOKEN_ADDRESS and VEIL_AUCTION_ADDRESS " +
          "(deployed BSC testnet addresses)."
      );
    }
    const rpcUrl = options.rpcUrl ?? process.env.VEIL_RPC_URL ?? DEFAULT_BSC_TESTNET_RPC;

    this.provider = new ethers.JsonRpcProvider(rpcUrl);
    this.wallet = new ethers.Wallet(privateKey, this.provider);
    this.address = this.wallet.address;
    this.auctionAddress = auctionAddress;
    this.token = new ethers.Contract(tokenAddress, TOKEN_ABI, this.wallet);
    this.auction = new ethers.Contract(auctionAddress, AUCTION_ABI, this.wallet);
  }

  /** Build from environment; still requires the explicit live flag. */
  static fromEnv(live: boolean): LiveAdapter {
    return new LiveAdapter({ live });
  }

  /** Hard chain check: BSC testnet (97) or nothing signs. */
  private async assertTestnet(): Promise<void> {
    const network = await this.provider.getNetwork();
    if (network.chainId !== BSC_TESTNET_CHAIN_ID) {
      throw new Error(
        `refusing to operate: expected BSC testnet chain 97, got chain ${network.chainId}. ` +
          "This desk never touches mainnet or real funds."
      );
    }
  }

  async listAuctions(): Promise<AuctionView[]> {
    await this.assertTestnet();
    const count = Number(await this.auction.auctionCount());
    const views: AuctionView[] = [];
    for (let i = 0; i < count; i++) {
      views.push(await this.getAuction(i));
    }
    return views;
  }

  async getAuction(auctionId: number): Promise<AuctionView> {
    await this.assertTestnet();
    const r = await this.auction.getAuction(auctionId);
    return {
      id: auctionId,
      itemLabel: String(r.itemLabel),
      seller: String(r.seller),
      endTime: Number(r.endTime),
      bidCount: Number(r.bidCount),
      state: STATE_NAMES[Number(r.state)] ?? "Cancelled",
    };
  }

  async placeBid(auctionId: number, amount: bigint): Promise<void> {
    await this.assertTestnet();
    await this.ensureOperator();

    // Encrypt the bid amount client-side via the Zama relayer SDK. The
    // plaintext amount never leaves this process; the chain receives
    // only the ciphertext handle + input proof.
    const { handle, inputProof } = await this.encryptBid(amount);
    const tx = await this.auction.placeBid(auctionId, handle, inputProof);
    await tx.wait();
    this.localEscrow.set(auctionId, (this.localEscrow.get(auctionId) ?? 0n) + amount);
  }

  async getOwnEscrow(auctionId: number): Promise<bigint> {
    // The escrow handle is not user-decryptable on chain (only the
    // auction contract holds ACL), so the desk tracks its own bids
    // locally — it knows exactly what it submitted.
    return this.localEscrow.get(auctionId) ?? 0n;
  }

  async nowSec(): Promise<number> {
    return Math.floor(Date.now() / 1000);
  }

  private async ensureOperator(): Promise<void> {
    if (this.operatorReady) {
      return;
    }
    const isOp: boolean = await this.token.isOperator(this.address, this.auctionAddress);
    if (!isOp) {
      const until = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
      const tx = await this.token.setOperator(this.auctionAddress, until);
      await tx.wait();
    }
    this.operatorReady = true;
  }

  /**
   * Encrypt a bid with @zama-fhe/relayer-sdk:
   * createEncryptedInput(auction, signer).add64(amount).encrypt().
   * Needs the chain-97 FHEVM deployment addresses in VEIL_FHEVM_* env
   * vars; throws a descriptive error until they are configured.
   */
  private async encryptBid(amount: bigint): Promise<{ handle: string; inputProof: string }> {
    const required = [
      "VEIL_FHEVM_ACL_ADDRESS",
      "VEIL_FHEVM_KMS_ADDRESS",
      "VEIL_FHEVM_INPUT_VERIFIER_ADDRESS",
      "VEIL_FHEVM_DECRYPTION_VERIFIER_ADDRESS",
      "VEIL_FHEVM_INPUT_VERIFICATION_VERIFIER_ADDRESS",
      "VEIL_FHEVM_GATEWAY_CHAIN_ID",
      "VEIL_FHEVM_RELAYER_URL",
    ];
    const missing = required.filter((name) => !process.env[name]);
    if (missing.length > 0) {
      throw new Error(
        `LiveAdapter skeleton: FHEVM relayer config incomplete, missing ${missing.join(", ")}. ` +
          "Set these from the BSC testnet FHEVM deployment before live bidding."
      );
    }

    // Dynamic import keeps the offline paths free of relayer loading.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sdk: any = await import("@zama-fhe/relayer-sdk");
    const instance = await sdk.createInstance({
      aclContractAddress: process.env.VEIL_FHEVM_ACL_ADDRESS,
      kmsContractAddress: process.env.VEIL_FHEVM_KMS_ADDRESS,
      inputVerifierContractAddress: process.env.VEIL_FHEVM_INPUT_VERIFIER_ADDRESS,
      verifyingContractAddressDecryption: process.env.VEIL_FHEVM_DECRYPTION_VERIFIER_ADDRESS,
      verifyingContractAddressInputVerification:
        process.env.VEIL_FHEVM_INPUT_VERIFICATION_VERIFIER_ADDRESS,
      chainId: 97,
      gatewayChainId: Number(process.env.VEIL_FHEVM_GATEWAY_CHAIN_ID),
      network: process.env.VEIL_RPC_URL ?? DEFAULT_BSC_TESTNET_RPC,
      relayerUrl: process.env.VEIL_FHEVM_RELAYER_URL,
    });
    const encrypted = await instance
      .createEncryptedInput(this.auctionAddress, this.address)
      .add64(amount)
      .encrypt();
    return {
      handle: ethers.hexlify(encrypted.handles[0]),
      inputProof: ethers.hexlify(encrypted.inputProof),
    };
  }
}

// --------------------------------------------------------------------
// CLI
// --------------------------------------------------------------------

function parseArgs(argv: string[]): Map<string, string | true> {
  const args = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const name = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args.set(name, next);
        i++;
      } else {
        args.set(name, true);
      }
    }
  }
  return args;
}

function strategyFromArgs(args: Map<string, string | true>): Strategy {
  const maxPrice = parseCveil(String(args.get("max-price") ?? "500"));
  const budget = parseCveil(String(args.get("budget") ?? String(args.get("max-price") ?? "500")));
  return {
    maxPrice,
    budget,
    incrementBps: Number(args.get("increment-bps") ?? 500),
    pollIntervalMs: Number(args.get("poll-ms") ?? 2000),
    snipeWindowSec: Number(args.get("snipe-window") ?? 15),
    maxTopUps: Number(args.get("max-top-ups") ?? 6),
  };
}

function logEntry(entry: DecisionLogEntry): void {
  const d = entry.decision;
  const bidText = entry.executed
    ? `bid +${formatCveil(d.amount)} cVEIL -> total ${formatCveil(d.targetTotal)}`
    : d.action;
  console.log(
    `[t=${entry.atSec}] auction ${entry.auctionId} "${entry.view.itemLabel}" ` +
      `bidders=${entry.view.bidCount} escrow=${formatCveil(entry.ownEscrowBefore)} -> ${bidText} (${d.reason})`
  );
}

/** Offline demo: simulated auction, two rivals, desk ladder + snipe. */
async function runDemo(strategy: Strategy): Promise<void> {
  const sim = new SealedAuctionSimulator(1_000);
  const seller = "seller";
  const deskAddress = "agent-desk";
  const rivals: Array<{ address: string; bidAtSec: number; amount: bigint }> = [
    { address: "rival-a", bidAtSec: 1_010, amount: parseCveil("320") },
    { address: "rival-b", bidAtSec: 1_025, amount: parseCveil("430") },
  ];

  sim.faucetMint(deskAddress, parseCveil("1000"));
  for (const rival of rivals) {
    sim.faucetMint(rival.address, parseCveil("1000"));
    sim.setOperator(rival.address, AUCTION_CONTRACT, Number.MAX_SAFE_INTEGER);
  }

  const auctionId = sim.createAuction(seller, "Demo sealed lot", 60, parseCveil("100"));
  const adapter = new SimulatorAdapter(sim, deskAddress);
  adapter.ensureOperator();
  const desk = new AgentDesk(adapter, strategy, { logger: logEntry });
  desk.watch(auctionId);

  console.log(
    `VeilDesk offline demo — auction ${auctionId}, maxPrice ${formatCveil(strategy.maxPrice)} cVEIL, ` +
      `budget ${formatCveil(strategy.budget)} cVEIL`
  );
  for (let t = 1_000; t < 1_060; t += 5) {
    sim.setNow(t);
    for (const rival of rivals) {
      if (rival.bidAtSec === t) {
        sim.placeBid(auctionId, rival.address, rival.amount);
        console.log(`[t=${t}] rival ${rival.address} placed a sealed bid (amount hidden)`);
      }
    }
    await desk.pollOnce();
  }

  sim.setNow(1_060);
  sim.close(auctionId);
  const settlement = sim.settle(auctionId);
  console.log(
    `settled: winner=${settlement.winner ?? "none"} winningBid=${formatCveil(settlement.winningBid)} cVEIL ` +
      `reserve=${formatCveil(settlement.reserve)} cVEIL reserveMet=${settlement.reserveMet}`
  );
  console.log(
    `balances: desk=${formatCveil(sim.balanceOf(deskAddress))} seller=${formatCveil(sim.balanceOf(seller))} ` +
      rivals.map((r) => `${r.address}=${formatCveil(sim.balanceOf(r.address))}`).join(" ")
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const strategy = strategyFromArgs(args);

  if (args.get("live") === true) {
    // Explicit --live: BSC testnet only, faucet funds only. LiveAdapter
    // throws unless VEIL_TESTNET_PRIVATE_KEY and the contract address
    // env vars are set, and re-checks chainId === 97 before signing.
    const adapter = LiveAdapter.fromEnv(true);
    const desk = new AgentDesk(adapter, strategy, { logger: logEntry });
    const auctionArg = args.get("auction");
    if (typeof auctionArg === "string") {
      desk.watch(Number(auctionArg));
    }
    const maxPolls = Number(args.get("polls") ?? 100);
    await desk.run(maxPolls);
    return;
  }

  await runDemo(strategy);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
