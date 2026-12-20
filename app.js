"use strict";
/* ════════════════════════════════════════════════════════════════════════════
   VeilDesk frontend — confidential sealed-bid trading desk (Zama FHE / BSC)

   This file contains a LOCAL MOCK FHE ENGINE that mirrors the semantics of
   contracts/VeilToken.sol and contracts/SealedAuction.sol exactly:
     · values live in a private vault keyed by opaque 32-byte handles
     · the UI only ever renders handles; plaintext appears solely through
       ACL-authorized "decrypt" actions (owner, granted auditor, or public
       decryption after close)
     · comparisons (gt / le) and select() run "under encryption" in-engine
     · transfers silently move zero on insufficient balance (never revert)
     · faucet cap 10,000 cVEIL + 60s cooldown; cumulative escrow bids;
       strict-> ranking so ties keep the earlier bidder; close() makes only
       winning bid + winner index + reserve publicly decryptable; settle()
       verifies the (simulated) KMS proof, pays seller, refunds losers.

   Live mode: the deploy script fills DEPLOYMENT below; the Zama relayer SDK
   then encrypts inputs in-browser. The simulation needs no network at all.
   ════════════════════════════════════════════════════════════════════════════ */

// ── Deployment config (filled by scripts/deploy on BSC testnet, chain 97) ──
const DEPLOYMENT = {
  chainId: 97,
  token: "0xa5723D3FAE55D2228e553B7A3f94BA961e49C8F9",    // VeilToken (cVEIL) address — deploy script writes this
  auction: "0xc9D28BB5234c3D2755cd3A69D9a2581363aeA366",  // SealedAuction address — deploy script writes this
  explorer: "https://testnet.bscscan.com",
};

const DECIMALS = 6;
const UNIT = 10 ** DECIMALS;               // 1 cVEIL = 1,000,000 micro-units
const FAUCET_CAP = 10_000 * UNIT;
const FAUCET_COOLDOWN_S = 60;
const MAX_BIDDERS = 64;

const toMicro = (v) => Math.round(Number(v) * UNIT);
const fromMicro = (m) => m / UNIT;
const fmt = (m) => fromMicro(m).toLocaleString("en-US", { maximumFractionDigits: 6 });
const shortHandle = (h) => (h ? h.slice(0, 10) + "…" + h.slice(-6) : "—");
const shortAddr = (a) => a.slice(0, 6) + "…" + a.slice(-4);

/* ════════════════════════ Mock FHE engine ════════════════════════
   The vault is the "coprocessor": handle -> { value, acl:Set, public:bool }.
   Nothing outside this section may read vault values directly; UI code goes
   through fhe.decrypt(handle, requester) which enforces the ACL.          */
const fhe = (() => {
  const vault = new Map();
  const randHex = (bytes) => {
    const arr = new Uint8Array(bytes);
    crypto.getRandomValues(arr);
    return "0x" + [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  function store(value, owners = []) {
    const h = randHex(32);
    vault.set(h, { value, acl: new Set(owners), pub: false });
    return h;
  }
  const raw = (h) => vault.get(h); // engine-internal only
  return {
    // FHE.asEuint64 / fromExternal: encrypt a plaintext, ACL -> contract+owner
    encrypt(value, owner) { return store(value, owner ? ["contract", owner] : ["contract"]); },
    zero() { return store(0, ["contract"]); },
    add(a, b, owners = []) { return store(raw(a).value + raw(b).value, ["contract", ...owners]); },
    sub(a, b, owners = []) { return store(raw(a).value - raw(b).value, ["contract", ...owners]); },
    // Homomorphic comparisons return encrypted booleans (engine-internal)
    le(a, b) { return { __ebool: raw(a).value <= raw(b).value }; },
    gt(a, b) { return { __ebool: raw(a).value > raw(b).value }; },
    select(cond, a, b, owners = []) {
      return store(cond.__ebool ? raw(a).value : raw(b).value, ["contract", ...owners]);
    },
    selectIdx(cond, idxValue, b) { // euint32 winner-index select
      return store(cond.__ebool ? idxValue : raw(b).value, ["contract"]);
    },
    allow(h, who) { raw(h).acl.add(who); },
    makePubliclyDecryptable(h) { raw(h).pub = true; },
    isPublic(h) { return raw(h).pub; },
    canDecrypt(h, who) { const e = raw(h); return !!e && (e.pub || e.acl.has(who)); },
    decrypt(h, who) {
      const e = raw(h);
      if (!e) throw new Error("Unknown ciphertext handle");
      if (!e.pub && !e.acl.has(who)) throw new Error("ACL denied: " + who + " may not decrypt " + shortHandle(h));
      return e.value;
    },
    // Simulated KMS proof: binds the three clear values to their handles.
    // settle() "verifies" it exactly like FHE.checkSignatures on chain.
    kmsProof(handles, clears) {
      const body = handles.join("|") + "|" + clears.join("|");
      let x = 0; for (const c of body) x = (x * 31 + c.charCodeAt(0)) >>> 0;
      return "0x" + x.toString(16).padStart(8, "0") + randHex(28).slice(2);
    },
    verifyKms(handles, clears, proof) {
      // Recompute the binding digest; mismatch => proof rejected.
      const body = handles.join("|") + "|" + clears.join("|");
      let x = 0; for (const c of body) x = (x * 31 + c.charCodeAt(0)) >>> 0;
      return proof.startsWith("0x" + x.toString(16).padStart(8, "0"));
    },
  };
})();

/* ════════════════════════ Accounts ════════════════════════ */
const ACCOUNTS = [
  { id: "seller",  name: "Seller",  role: "admin",   addr: "0x5E11E400000000000000000000000000000000A1", color: "#fbbf24" },
  { id: "alice",   name: "Alice",   role: "bidder",  addr: "0xA11CE000000000000000000000000000000000B2", color: "#2dd4bf" },
  { id: "bob",     name: "Bob",     role: "bidder",  addr: "0xB0B00000000000000000000000000000000000C3", color: "#818cf8" },
  { id: "carol",   name: "Carol",   role: "bidder",  addr: "0xCA401000000000000000000000000000000000D4", color: "#f472b6" },
  { id: "auditor", name: "Auditor", role: "auditor", addr: "0xA0D170400000000000000000000000000000000E5", color: "#94a3b8" },
];
const byId = (id) => ACCOUNTS.find((a) => a.id === id);
const byAddr = (addr) => ACCOUNTS.find((a) => a.addr === addr);
const AUCTION_ADDR = "0x5EA1ED00000000000000000000000000000000F6";
const ADMIN = "seller";

/* ════════════════════════ Chain simulation state ════════════════════════ */
const chain = {
  block: 41_208_117,
  balances: {},          // addr -> handle
  totalSupply: fhe.zero(),
  operators: {},         // owner addr -> { operator addr -> until (ms) }
  lastFaucetAt: {},      // addr -> ms
  balanceGrants: [],     // {owner, viewer} — for UI listing
  aggregateGrantedTo: new Set(),
  auctions: [],          // {id, seller, itemLabel, endTime, state, reserve, highestBid, winnerIndex, bidders[], escrowOf{}, hasBid{}, clearWinningBid, clearWinner, reserveMet, revealed}
  events: [],            // {block, tx, name, payload}
};
for (const a of ACCOUNTS) chain.balances[a.addr] = fhe.encrypt(0, a.addr);
chain.balances[AUCTION_ADDR] = fhe.encrypt(0, "contract");

function emit(name, payload) {
  chain.block += 1;
  const tx = "0x" + [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
  chain.events.unshift({ block: chain.block, tx: tx + "…", name, payload });
  renderExplorer();
}

/* ── VeilToken semantics (mirror of VeilToken.sol) ── */
function tokenMint(toAddr, micro) {
  const now = Date.now();
  const retryAt = (chain.lastFaucetAt[toAddr] || 0) + FAUCET_COOLDOWN_S * 1000;
  if (now < retryAt) throw new Error(`FaucetCooldown — retry in ${Math.ceil((retryAt - now) / 1000)}s`);
  chain.lastFaucetAt[toAddr] = now;
  const amount = fhe.encrypt(micro, toAddr);
  const cap = fhe.encrypt(FAUCET_CAP);
  const minted = fhe.select(fhe.le(amount, cap), amount, cap, [toAddr]); // min(amount, cap) under FHE
  chain.balances[toAddr] = fhe.add(chain.balances[toAddr], minted, [toAddr]);
  chain.totalSupply = fhe.add(chain.totalSupply, minted);
  for (const v of chain.aggregateGrantedTo) fhe.allow(chain.totalSupply, v); // keep auditor handle current
  emit("ConfidentialMint", `to=${shortAddr(toAddr)} · minted=${shortHandle(minted)} · balance=${shortHandle(chain.balances[toAddr])}`);
  return minted;
}
function tokenTransfer(fromAddr, toAddr, amountHandle) {
  // select(le(amount, balance), amount, 0) — never reverts, leaks nothing
  const moved = fhe.select(fhe.le(amountHandle, chain.balances[fromAddr]), amountHandle, fhe.zero(), [fromAddr, toAddr]);
  chain.balances[fromAddr] = fhe.sub(chain.balances[fromAddr], moved, [fromAddr]);
  chain.balances[toAddr] = fhe.add(chain.balances[toAddr], moved, [toAddr]);
  emit("ConfidentialTransfer", `from=${shortAddr(fromAddr)} → to=${shortAddr(toAddr)} · amount=${shortHandle(moved)}`);
  return moved;
}
function isOperator(owner, op) { return ((chain.operators[owner] || {})[op] || 0) >= Date.now(); }
function tokenSetOperator(owner, op, untilMs) {
  (chain.operators[owner] ||= {})[op] = untilMs;
  emit("OperatorSet", `owner=${shortAddr(owner)} · operator=${shortAddr(op)} · until=${new Date(untilMs).toISOString().slice(0, 19)}Z`);
}
function tokenGrantBalanceView(owner, viewer) {
  fhe.allow(chain.balances[owner], viewer);
  if (!chain.balanceGrants.some((g) => g.owner === owner && g.viewer === viewer))
    chain.balanceGrants.push({ owner, viewer });
  emit("BalanceViewGranted", `owner=${shortAddr(owner)} · viewer=${shortAddr(viewer)} · handle=${shortHandle(chain.balances[owner])}`);
}
function tokenGrantAggregateView(caller, viewer) {
  if (caller !== byId(ADMIN).addr) throw new Error("NotAdmin — only the token admin (Seller) can grant the aggregate view");
  fhe.allow(chain.totalSupply, viewer);
  chain.aggregateGrantedTo.add(viewer);
  emit("AggregateViewGranted", `viewer=${shortAddr(viewer)} · supply=${shortHandle(chain.totalSupply)}`);
}

/* ── SealedAuction semantics (mirror of SealedAuction.sol) ── */
function auctionCreate(sellerAddr, itemLabel, durationS, reserveMicro) {
  if (!durationS || durationS <= 0) throw new Error("InvalidDuration");
  const id = chain.auctions.length;
  const a = {
    id, seller: sellerAddr, itemLabel, endTime: Date.now() + durationS * 1000,
    state: "Open", reserve: fhe.encrypt(reserveMicro), highestBid: fhe.zero(),
    winnerIndex: fhe.zero(), bidders: [], escrowOf: {}, hasBid: {},
    clearWinningBid: null, clearWinner: null, clearReserve: null, reserveMet: null, revealed: false,
  };
  chain.auctions.push(a);
  emit("AuctionCreated", `id=${id} · seller=${shortAddr(sellerAddr)} · "${itemLabel}" · reserve=${shortHandle(a.reserve)} · ends=${new Date(a.endTime).toISOString().slice(11, 19)}Z`);
  return a;
}
let SEEDING = false; // suppress UI toasts while pre-seeding the demo scenario
function auctionPlaceBid(id, bidderAddr, bidMicro) {
  const a = chain.auctions[id];
  if (!a || a.state !== "Open") throw new Error("AuctionNotOpen");
  if (Date.now() >= a.endTime) throw new Error("BiddingEnded");
  if (bidderAddr === a.seller) throw new Error("SellerCannotBid");
  if (!isOperator(bidderAddr, AUCTION_ADDR)) {
    tokenSetOperator(bidderAddr, AUCTION_ADDR, Date.now() + 365 * 24 * 3600 * 1000);
    if (!SEEDING) toast("Operator approved", "SealedAuction set as cVEIL operator (ERC-7984 style) so it can escrow your encrypted bid.");
  }
  let idx;
  if (!a.hasBid[bidderAddr]) {
    if (a.bidders.length >= MAX_BIDDERS) throw new Error("TooManyBidders");
    a.bidders.push(bidderAddr); a.hasBid[bidderAddr] = true;
    a.escrowOf[bidderAddr] = fhe.zero(); idx = a.bidders.length;
  } else idx = a.bidders.indexOf(bidderAddr) + 1;
  const bid = fhe.encrypt(bidMicro, bidderAddr);
  const escrowed = tokenTransfer(bidderAddr, AUCTION_ADDR, bid); // moves min(bid, balance)
  const rankingBid = fhe.add(a.escrowOf[bidderAddr], escrowed);
  a.escrowOf[bidderAddr] = rankingBid;
  const wins = fhe.gt(rankingBid, a.highestBid);                 // strict > : ties keep incumbent
  a.highestBid = fhe.select(wins, rankingBid, a.highestBid);
  a.winnerIndex = fhe.selectIdx(wins, idx, a.winnerIndex);
  emit("BidPlaced", `auction=${id} · bidder=${shortAddr(bidderAddr)} · bid=${shortHandle(bid)} · escrow=${shortHandle(rankingBid)} · bidCount=${a.bidders.length}`);
  return { escrowed, rankingBid };
}
function auctionClose(id) {
  const a = chain.auctions[id];
  if (!a || a.state !== "Open") throw new Error("AuctionNotOpen");
  if (Date.now() < a.endTime) throw new Error("BiddingStillOpen");
  a.state = "Closed";
  fhe.makePubliclyDecryptable(a.highestBid);
  fhe.makePubliclyDecryptable(a.winnerIndex);
  fhe.makePubliclyDecryptable(a.reserve);
  emit("AuctionClosed", `id=${id} · bidCount=${a.bidders.length} · publiclyDecryptable=[highestBid, winnerIndex, reserve] · losing bids stay sealed`);
}
function auctionPublicDecrypt(id) {
  const a = chain.auctions[id];
  // Anyone may decrypt the three public handles via the KMS.
  const clearWinningBid = fhe.decrypt(a.highestBid, "public");
  const clearWinnerIndex = fhe.decrypt(a.winnerIndex, "public");
  const clearReserve = fhe.decrypt(a.reserve, "public");
  const proof = fhe.kmsProof([a.highestBid, a.winnerIndex, a.reserve], [clearWinningBid, clearWinnerIndex, clearReserve]);
  return { clearWinningBid, clearWinnerIndex, clearReserve, proof };
}
function auctionSettle(id, d) {
  const a = chain.auctions[id];
  if (!a || a.state !== "Closed") throw new Error("AuctionNotClosed");
  const ok = fhe.verifyKms([a.highestBid, a.winnerIndex, a.reserve], [d.clearWinningBid, d.clearWinnerIndex, d.clearReserve], d.proof);
  if (!ok) throw new Error("KMS proof verification failed (FHE.checkSignatures)");
  a.state = "Settled";
  a.clearWinningBid = d.clearWinningBid; a.clearReserve = d.clearReserve;
  a.reserveMet = d.clearWinnerIndex !== 0 && d.clearWinningBid >= d.clearReserve;
  let winner = null;
  if (a.reserveMet) {
    winner = a.bidders[d.clearWinnerIndex - 1];
    a.clearWinner = winner;
    tokenTransfer(AUCTION_ADDR, a.seller, a.highestBid); // encrypted payout
  }
  for (const b of a.bidders) {
    if (a.reserveMet && b === winner) continue;
    tokenTransfer(AUCTION_ADDR, b, a.escrowOf[b]);       // encrypted refund
  }
  emit("AuctionSettled", `id=${id} · winner=${winner ? shortAddr(winner) : "none"} · winningBid=${shortHandle(a.highestBid)} (publicly decrypted at close) · reserveMet=${a.reserveMet} · payouts=encrypted`);
}
function auctionCancel(id, caller) {
  const a = chain.auctions[id];
  if (caller !== a.seller) throw new Error("NotSeller");
  if (a.state !== "Open") throw new Error("AuctionNotOpen");
  if (a.bidders.length !== 0) throw new Error("HasBids — cannot cancel after bids");
  a.state = "Cancelled";
  emit("AuctionCancelled", `id=${id}`);
}

/* ════════════════════════ UI state ════════════════════════ */
const ui = {
  current: "alice",
  selectedAuction: 0,
  balanceRevealed: false,
  supplyRevealed: false,
  decrypting: {},   // auctionId -> true while KMS "decrypts"
  agent: { running: false, timer: null, principal: null, auctionId: null, spent: 0, lastBid: 0, step: 0 },
};
const $ = (id) => document.getElementById(id);
const cur = () => byId(ui.current);

function toast(title, body, kind = "") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = `<strong>${title}</strong>${body}`;
  $("toastStack").appendChild(el);
  setTimeout(() => el.remove(), 5200);
}
const lockSvg = `<svg viewBox="0 0 16 16" class="ic"><rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;
const eyeSvg = `<svg viewBox="0 0 16 16" class="ic"><path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8Z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>`;

/* ════════════════════════ Rendering ════════════════════════ */
function renderAccounts() {
  $("accountGrid").innerHTML = ACCOUNTS.map((a) => `
    <button class="account-btn ${a.id === ui.current ? "active" : ""}" data-acct="${a.id}" role="radio" aria-checked="${a.id === ui.current}">
      <span class="avatar" style="background:${a.color}">${a.name[0]}</span>
      <span>${a.name}</span><small>${a.role}</small>
    </button>`).join("");
  document.querySelectorAll("[data-acct]").forEach((b) => b.addEventListener("click", () => switchAccount(b.dataset.acct)));
}
function switchAccount(id) {
  ui.current = id; ui.balanceRevealed = false; ui.supplyRevealed = false;
  renderAll();
  toast("Account switched", `Now acting as <strong style="display:inline">${cur().name}</strong> (${shortAddr(cur().addr)}). Encrypted views re-locked.`);
}
function renderWallet() {
  const a = cur();
  $("walletAddr").textContent = shortAddr(a.addr);
  $("walletAddr").title = a.addr;
  $("balanceHandle").textContent = shortHandle(chain.balances[a.addr]);
  $("balanceHandle").title = chain.balances[a.addr];
  const op = isOperator(a.addr, AUCTION_ADDR);
  $("operatorState").textContent = op ? "active" : "not set";
  $("operatorState").className = "pill " + (op ? "pill-on" : "pill-off");
  const bv = $("balanceValue");
  if (ui.balanceRevealed) {
    bv.textContent = fmt(fhe.decrypt(chain.balances[a.addr], a.addr)) + " cVEIL";
    bv.classList.remove("locked");
    $("decryptBalanceBtn").textContent = "Hide balance";
  } else {
    bv.textContent = "•••••• cVEIL"; bv.classList.add("locked");
    $("decryptBalanceBtn").textContent = "Decrypt my balance";
  }
  // mint cooldown
  const retryAt = (chain.lastFaucetAt[a.addr] || 0) + FAUCET_COOLDOWN_S * 1000;
  const left = Math.ceil((retryAt - Date.now()) / 1000);
  $("mintCooldown").hidden = left <= 0;
  if (left > 0) $("mintCooldownSecs").textContent = left;
  $("mintBtn").disabled = left > 0;
}
function countdownText(a) {
  const ms = a.endTime - Date.now();
  if (a.state !== "Open") return a.state === "Closed" ? "awaiting settlement" : "finished";
  if (ms <= 0) return "ended — ready to close";
  const s = Math.ceil(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
function renderAuctions() {
  $("auctionCountTag").textContent = `${chain.auctions.length} auction${chain.auctions.length === 1 ? "" : "s"}`;
  if (!chain.auctions.length) { $("auctionList").innerHTML = `<div class="empty-note">No auctions yet — create one from the left panel.</div>`; return; }
  $("auctionList").innerHTML = chain.auctions.map((a) => {
    const seller = byAddr(a.seller);
    const ended = Date.now() >= a.endTime;
    const mine = a.hasBid[cur().addr];
    return `
    <article class="auction-card ${ui.selectedAuction === a.id ? "selected" : ""}" data-auction="${a.id}">
      <div class="auction-top">
        <div><div class="auction-title">${a.itemLabel}</div><div class="auction-id">auction #${a.id} · seller ${seller ? seller.name : shortAddr(a.seller)}</div></div>
        <span class="state-pill state-${a.state.toLowerCase()}">${a.state}</span>
      </div>
      <div class="auction-grid">
        <div class="stat"><div class="stat-label">Sealed bids</div><div class="stat-value">${a.bidders.length}</div></div>
        <div class="stat"><div class="stat-label">Countdown</div><div class="stat-value countdown ${ended && a.state === "Open" ? "done" : ""}" data-countdown="${a.id}">${countdownText(a)}</div></div>
        <div class="stat"><div class="stat-label">Highest bid</div><div class="stat-value mono" title="${a.highestBid}">${a.revealed ? fmt(a.clearWinningBid) + " cVEIL" : shortHandle(a.highestBid)}</div></div>
        <div class="stat"><div class="stat-label">Reserve</div><div class="stat-value mono" title="${a.reserve}">${a.revealed ? fmt(a.clearReserve) + " cVEIL" : shortHandle(a.reserve)}</div></div>
      </div>
      ${a.state === "Open" ? `<div class="sealed-strip">${lockSvg}<span>Leader, amounts and reserve are ciphertexts. ${mine ? "You have a sealed bid in this auction." : "You have not bid yet."} Nobody — not the seller, not rivals, not the chain — can see who is winning.</span></div>` : ""}
      ${a.revealed ? `<div class="sealed-strip">${eyeSvg}<span>Winner publicly decrypted: <strong style="color:var(--green)">${a.clearWinner ? byAddr(a.clearWinner).name : "no winner (reserve not met)"}</strong>${a.clearWinner ? ` at ${fmt(a.clearWinningBid)} cVEIL` : ""}. All losing bids remain sealed below.</span></div>` : ""}
      <div class="auction-actions">
        <button class="btn btn-outline btn-sm" data-select="${a.id}">Select for bidding</button>
        ${a.state === "Open" && ended ? `<button class="btn btn-primary btn-sm" data-close="${a.id}">Close auction</button>` : ""}
        ${a.state === "Open" && !ended ? `<button class="btn btn-ghost btn-sm" data-skip="${a.id}">Demo: fast-forward to end</button>` : ""}
        ${a.state === "Open" && a.bidders.length === 0 && cur().addr === a.seller ? `<button class="btn btn-danger btn-sm" data-cancel="${a.id}">Cancel</button>` : ""}
      </div>
    </article>`;
  }).join("");
  document.querySelectorAll("[data-select]").forEach((b) => b.addEventListener("click", () => { ui.selectedAuction = +b.dataset.select; syncSelects(); renderAuctions(); renderBid(); $("panel-bid").scrollIntoView({ behavior: "smooth", block: "center" }); }));
  document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => doClose(+b.dataset.close)));
  document.querySelectorAll("[data-skip]").forEach((b) => b.addEventListener("click", () => { chain.auctions[+b.dataset.skip].endTime = Date.now() - 1000; toast("Time fast-forwarded", "Demo clock moved past the deadline. In production the deadline is block time — nobody can move it.", "warn"); renderAll(); }));
  document.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", () => { try { auctionCancel(+b.dataset.cancel, cur().addr); toast("Auction cancelled", "Cancelled before any bid was placed."); } catch (e) { toast("Cancel failed", e.message, "err"); } renderAll(); }));
}
function syncSelects() {
  const opts = chain.auctions.map((a) => `<option value="${a.id}">#${a.id} — ${a.itemLabel} (${a.state}, ${a.bidders.length} bids)</option>`).join("");
  $("bidAuctionSelect").innerHTML = opts || `<option value="">No auctions</option>`;
  $("agentAuctionSelect").innerHTML = opts || `<option value="">No auctions</option>`;
  $("bidAuctionSelect").value = ui.selectedAuction;
  $("agentAuctionSelect").value = ui.selectedAuction;
}
function renderBid() {
  const a = chain.auctions[ui.selectedAuction];
  const me = cur().addr;
  if (a && a.hasBid[me]) {
    $("myEscrowHandle").textContent = shortHandle(a.escrowOf[me]);
    $("myEscrowHandle").title = a.escrowOf[me];
    // Own escrow: the bidder knows what they sent; show own total (private desk view)
    $("myEscrowValue").innerHTML = `<strong style="color:var(--teal)">${fmt(ownEscrow(a, me))} cVEIL</strong> <span style="color:var(--faint)">(visible only to you)</span>`;
  } else {
    $("myEscrowHandle").textContent = "no bid yet";
    $("myEscrowValue").textContent = "—";
  }
  const open = a && a.state === "Open" && Date.now() < a.endTime;
  $("bidBtn").disabled = !open;
  $("bidBtn").textContent = open ? "Encrypt & place bid" : (a && a.state === "Open" ? "Bidding ended" : "Auction not open");
}
// The bidder's own escrow total is known to the bidder (they authored every
// top-up); tracked locally per bidder, never rendered to anyone else.
const ownEscrows = {};
function ownEscrow(a, addr) { return ownEscrows[a.id + ":" + addr] || 0; }
function renderResults() {
  const list = chain.auctions.filter((a) => a.state !== "Open");
  if (!list.length) {
    $("resultsList").innerHTML = `<div class="empty-note">No closed auctions yet. Let a countdown finish (or fast-forward), then close it here — only the winner will be revealed.</div>`;
    return;
  }
  $("resultsList").innerHTML = list.map((a) => {
    const decrypting = ui.decrypting[a.id];
    let inner = "";
    if (a.state === "Cancelled") inner = `<p class="hint">Cancelled by the seller before any bid. Nothing was escrowed, nothing to reveal.</p>`;
    else if (decrypting) inner = `<div class="decrypting"><span class="spinner"></span> KMS threshold decryption in progress — releasing exactly three values: winning bid, winner index, reserve…</div>`;
    else if (!a.revealed) inner = `
      <p class="hint">Bidding is closed and the three result handles are marked publicly decryptable. Losing bid handles were <strong>not</strong> marked — they can never be decrypted by anyone.</p>
      <button class="btn btn-primary btn-block" data-decrypt="${a.id}">Publicly decrypt result (KMS)</button>`;
    else {
      const winnerName = a.clearWinner ? byAddr(a.clearWinner).name : null;
      const losers = a.bidders.filter((b) => b !== a.clearWinner);
      inner = `
      <div class="reveal-grid">
        <div class="reveal-box win"><div class="r-label">Winner</div><div class="r-value">${winnerName || "—"}</div></div>
        <div class="reveal-box win"><div class="r-label">Winning bid</div><div class="r-value">${fmt(a.clearWinningBid)} cVEIL</div></div>
        <div class="reveal-box ${a.reserveMet ? "reserve-ok" : "reserve-no"}"><div class="r-label">Reserve ${fmt(a.clearReserve)} cVEIL</div><div class="r-value">${a.reserveMet ? "MET" : "NOT MET"}</div></div>
      </div>
      <div style="margin-top:12px">
        ${losers.length ? losers.map((b) => `<div class="loser-row"><span>${byAddr(b) ? byAddr(b).name : shortAddr(b)} — losing bid</span><code>${shortHandle(a.escrowOf[b])}</code><span class="lock-note">${lockSvg} sealed forever</span></div>`).join("") : `<p class="hint">No losing bids.</p>`}
      </div>
      ${a.state === "Closed" ? `<button class="btn btn-primary btn-block" data-settle="${a.id}">Verify KMS proof &amp; settle (pay seller, refund losers)</button>` : `<p class="hint" style="color:var(--green)">Settled — KMS proof verified on chain. Seller paid the encrypted winning amount; every losing escrow refunded as ciphertext. ${a.reserveMet ? "" : "Reserve was not met, so all escrows were refunded and the item stays with the seller."}</p>`}`;
    }
    return `<div class="result-card">
      <div class="auction-top"><div><div class="auction-title">${a.itemLabel}</div><div class="auction-id">auction #${a.id} · ${a.bidders.length} sealed bids · seller ${byAddr(a.seller).name}</div></div>
      <span class="state-pill state-${a.state.toLowerCase()}">${a.state}</span></div>${inner}</div>`;
  }).join("");
  document.querySelectorAll("[data-decrypt]").forEach((b) => b.addEventListener("click", () => doDecrypt(+b.dataset.decrypt)));
  document.querySelectorAll("[data-settle]").forEach((b) => b.addEventListener("click", () => doSettle(+b.dataset.settle)));
}
function renderAuditor() {
  const auditor = byId("auditor");
  $("supplyHandle").textContent = shortHandle(chain.totalSupply);
  $("supplyHandle").title = chain.totalSupply;
  const sv = $("supplyValue");
  if (ui.supplyRevealed) { sv.textContent = fmt(fhe.decrypt(chain.totalSupply, auditor.addr)) + " cVEIL"; sv.classList.remove("locked"); }
  else { sv.textContent = "•••••• cVEIL"; sv.classList.add("locked"); }
  $("grantAggregateBtn").disabled = ui.current !== ADMIN;
  $("grantAggregateBtn").textContent = ui.current === ADMIN ? "Admin: grant aggregate view" : "Admin: grant aggregate view (switch to Seller)";
  $("supplyMsg").textContent = chain.aggregateGrantedTo.has(auditor.addr)
    ? "Aggregate view granted. The Auditor can decrypt the total supply — and nothing else."
    : "Aggregate view not granted yet.";
  $("balanceGrants").innerHTML = chain.balanceGrants.length
    ? chain.balanceGrants.map((g) => `<div class="grant-item"><span>${byAddr(g.owner).name} → Auditor</span><span class="pill pill-on">granted</span></div>`).join("")
    : `<p class="hint">No balance grants yet. As any account, grant your own balance above, then switch to Auditor.</p>`;
  // Auditor's desk: what the auditor can / cannot decrypt
  $("auditorDesk").innerHTML = ACCOUNTS.filter((x) => x.id !== "auditor").map((x) => {
    const h = chain.balances[x.addr];
    const ok = fhe.canDecrypt(h, auditor.addr);
    return `<div class="desk-row">
      <span class="desk-who"><span class="avatar" style="background:${x.color};width:22px;height:22px;font-size:11px">${x.name[0]}</span>${x.name}'s balance</span>
      ${ok ? `<span class="desk-val">${fmt(fhe.decrypt(h, auditor.addr))} cVEIL</span>` : `<span class="desk-locked">${shortHandle(h)} · locked</span>`}
    </div>`;
  }).join("") + `<div class="desk-row"><span class="desk-who">Total supply (aggregate)</span>
      ${fhe.canDecrypt(chain.totalSupply, auditor.addr) ? `<span class="desk-val">${fmt(fhe.decrypt(chain.totalSupply, auditor.addr))} cVEIL</span>` : `<span class="desk-locked">${shortHandle(chain.totalSupply)} · locked</span>`}</div>`;
}
function renderTestnet() {
  const t = DEPLOYMENT.token, au = DEPLOYMENT.auction;
  $("tokenAddr").textContent = t ? shortAddr(t) : "deployment pending";
  $("tokenAddr").title = t || "";
  $("auctionAddr").textContent = au ? shortAddr(au) : "deployment pending";
  $("auctionAddr").title = au || "";
  if (t && au) $("deployNote").innerHTML = `Live on BSC testnet. <a href="${DEPLOYMENT.explorer}/address/${t}" target="_blank" rel="noopener">VeilToken on BscScan ↗</a> · <a href="${DEPLOYMENT.explorer}/address/${au}" target="_blank" rel="noopener">SealedAuction on BscScan ↗</a>. Inputs are encrypted in-browser with the Zama relayer SDK; this page still runs the identical flow against the local mock engine for an offline-safe demo.`;
}
function renderExplorer() {
  $("explorerBody").innerHTML = chain.events.slice(0, 60).map((e) => `
    <div class="explorer-row"><span class="blk">#${e.block.toLocaleString()}</span><span class="tx">${e.tx}</span><span class="ev">${e.name}</span><span class="pay">${e.payload}</span></div>`).join("");
}
function renderAll() { renderAccounts(); renderWallet(); renderAuctions(); syncSelects(); renderBid(); renderResults(); renderAuditor(); renderTestnet(); renderExplorer(); }

/* ════════════════════════ Actions ════════════════════════ */
function doMint() {
  const amt = Number($("mintAmount").value);
  if (!(amt > 0)) return toast("Invalid amount", "Enter an amount above zero.", "err");
  try {
    tokenMint(cur().addr, toMicro(amt));
    toast("Minted (encrypted)", `${fmt(Math.min(toMicro(amt), FAUCET_CAP))} cVEIL minted to ${cur().name}. The chain saw only a ciphertext handle.${amt > 10000 ? " Amount exceeded the cap and was clamped homomorphically to 10,000." : ""}`);
    ui.balanceRevealed = true;
  } catch (e) { toast("Mint failed", e.message, "err"); }
  renderAll();
}
function doCreate() {
  const label = $("itemLabel").value.trim() || "Untitled lot";
  const dur = Number($("durationSecs").value);
  const reserve = Number($("reservePrice").value);
  if (!(dur >= 10)) return toast("Invalid duration", "Duration must be at least 10 seconds for the demo.", "err");
  if (!(reserve >= 0)) return toast("Invalid reserve", "Reserve cannot be negative.", "err");
  try {
    const a = auctionCreate(cur().addr, label, dur, toMicro(reserve));
    ui.selectedAuction = a.id;
    toast("Auction created", `"${label}" is live for ${dur}s. Reserve submitted as ciphertext ${shortHandle(a.reserve)} — bidders cannot learn it.`);
  } catch (e) { toast("Create failed", e.message, "err"); }
  renderAll();
}
function doBid() {
  const a = chain.auctions[ui.selectedAuction];
  const amt = Number($("bidAmount").value);
  if (!a) return toast("No auction selected", "Create or select an auction first.", "err");
  if (!(amt > 0)) return toast("Invalid bid", "Enter an amount above zero.", "err");
  try {
    const { escrowed } = auctionPlaceBid(a.id, cur().addr, toMicro(amt));
    const moved = fhe.decrypt(escrowed, cur().addr); // bidder may decrypt own transfer amount
    ownEscrows[a.id + ":" + cur().addr] = (ownEscrows[a.id + ":" + cur().addr] || 0) + moved;
    if (moved < toMicro(amt)) toast("Bid escrowed (partial)", `Your encrypted balance covered only ${fmt(moved)} cVEIL, so that became your effective bid. Nobody else can tell — the transfer did not revert.`, "warn");
    else toast("Sealed bid placed", `${fmt(moved)} cVEIL escrowed under encryption. Rivals see a new handle and a bid count — nothing else.`);
  } catch (e) { toast("Bid failed", e.message, "err"); }
  renderAll();
}
function doClose(id) {
  try {
    auctionClose(id);
    toast("Auction closed", "Only the winning bid, winner index and reserve are now publicly decryptable. Every losing bid stays sealed forever.");
  } catch (e) { toast("Close failed", e.message, "err"); }
  renderAll();
  $("panel-results").scrollIntoView({ behavior: "smooth", block: "center" });
}
function doDecrypt(id) {
  ui.decrypting[id] = true; renderResults();
  setTimeout(() => {
    const a = chain.auctions[id];
    const d = auctionPublicDecrypt(id);
    a._pending = d;
    a.clearWinningBid = d.clearWinningBid; a.clearReserve = d.clearReserve;
    a.reserveMet = d.clearWinnerIndex !== 0 && d.clearWinningBid >= d.clearReserve;
    a.clearWinner = a.reserveMet ? a.bidders[d.clearWinnerIndex - 1] : null;
    a.revealed = true; ui.decrypting[id] = false;
    emit("PublicDecryption", `auction=${id} · winningBid=${shortHandle(a.highestBid)} · winnerIndex=${shortHandle(a.winnerIndex)} · reserve=${shortHandle(a.reserve)} · kmsProof=${shortHandle(d.proof)} · clear values released off-chain to all parties`);
    toast("Result decrypted", a.clearWinner ? `${byAddr(a.clearWinner).name} wins at ${fmt(d.clearWinningBid)} cVEIL. Losing bids remain ciphertexts.` : `Reserve not met — no winner. All escrows will be refunded.`);
    renderAll();
  }, 1400);
}
function doSettle(id) {
  const a = chain.auctions[id];
  try {
    auctionSettle(id, a._pending);
    toast("Settled", "KMS proof verified. Seller paid in ciphertext; losers refunded in ciphertext. The only plaintext ever published was the winning bid.");
  } catch (e) { toast("Settle failed", e.message, "err"); }
  renderAll();
}
function doGrantBalance() {
  if (ui.current === "auditor") return toast("Nothing to grant", "The Auditor cannot grant its own view — switch to an account holder first.", "warn");
  tokenGrantBalanceView(cur().addr, byId("auditor").addr);
  toast("Balance view granted", `${cur().name}'s balance is now decryptable by the Auditor. Zama ACL grants are persistent and cannot be revoked. Switch to Auditor to see it on the auditor's desk.`);
  renderAll();
}
function doGrantAggregate() {
  try {
    tokenGrantAggregateView(cur().addr, byId("auditor").addr);
    toast("Aggregate view granted", "The Auditor may now decrypt the total supply handle only. Individual balances remain locked.");
  } catch (e) { toast("Grant failed", e.message, "err"); }
  renderAll();
}
function doDecryptSupply() {
  try {
    fhe.decrypt(chain.totalSupply, byId("auditor").addr);
    ui.supplyRevealed = true; renderAuditor();
  } catch (e) {
    $("supplyMsg").innerHTML = `<span style="color:var(--red)">Decryption denied — the admin has not granted the aggregate view. The handle reveals nothing without the ACL grant.</span>`;
    toast("Decryption denied", "No aggregate ACL grant for the Auditor yet. Switch to Seller (admin) and grant it first.", "err");
  }
}

/* ════════════════════════ Agent desk ════════════════════════ */
function agentLog(msg, cls = "") {
  const log = $("agentLog");
  const empty = log.querySelector(".log-empty"); if (empty) empty.remove();
  const t = new Date().toTimeString().slice(0, 8);
  const div = document.createElement("div");
  div.className = "log-line " + cls;
  div.innerHTML = `<span class="t">[${t}]</span> ${msg}`;
  log.appendChild(div); log.scrollTop = log.scrollHeight;
}
function agentStart() {
  const ag = ui.agent;
  if (ag.running) return;
  const auctionId = Number($("agentAuctionSelect").value);
  const a = chain.auctions[auctionId];
  if (!a) return toast("No target auction", "Create an auction first.", "err");
  if (a.state !== "Open" || Date.now() >= a.endTime) return toast("Auction not open", "Pick an open auction for the agent.", "err");
  if (cur().addr === a.seller) return toast("Seller cannot bid", "Switch to a bidder account (Alice, Bob or Carol) to run the agent.", "err");
  if (ui.current === "auditor") return toast("Auditor does not trade", "Switch to a bidder account to run the agent.", "err");
  ag.running = true; ag.principal = cur(); ag.auctionId = auctionId;
  ag.spent = ownEscrow(a, ag.principal.addr); ag.lastBid = ag.spent; ag.step = 0;
  $("agentStatus").textContent = "running"; $("agentStatus").className = "pill pill-run";
  $("agentStartBtn").disabled = true; $("agentStopBtn").disabled = false;
  agentLog(`Agent online for ${ag.principal.name} → auction #${auctionId} "${a.itemLabel}"`, "sys");
  agentLog(`Strategy: max ${$("agentMax").value} cVEIL · budget ${$("agentBudget").value} · +${$("agentIncrement").value}%/step · every ${$("agentInterval").value}s. Rival bids are invisible — escalating blind, by design.`, "sys");
  agentTick();
  ag.timer = setInterval(agentTick, Math.max(2, Number($("agentInterval").value)) * 1000);
}
function agentTick() {
  const ag = ui.agent;
  const a = chain.auctions[ag.auctionId];
  const maxP = toMicro(Number($("agentMax").value));
  const budget = toMicro(Number($("agentBudget").value));
  const inc = Number($("agentIncrement").value) / 100;
  if (!a || a.state !== "Open" || Date.now() >= a.endTime) {
    agentLog(`Auction #${ag.auctionId} no longer open. Standing down with ${fmt(ag.spent)} cVEIL escrowed. Result will be publicly decrypted at close — until then, even I don't know if I won.`, "done");
    return agentStop(true);
  }
  const secsLeft = Math.ceil((a.endTime - Date.now()) / 1000);
  const ceiling = Math.min(maxP, budget);
  if (ag.spent >= ceiling) {
    agentLog(`At ceiling (${fmt(ceiling)} cVEIL). Holding position, ${secsLeft}s to deadline. No further bids — discipline over adrenaline.`, "warn");
    return;
  }
  // Escalate: first bid 40% of ceiling, then grow by increment toward ceiling.
  const target = ag.spent === 0 ? Math.round(ceiling * 0.4) : Math.min(ceiling, Math.round(ag.spent * (1 + inc)) + UNIT);
  const topUp = target - ag.spent;
  if (topUp <= 0) return;
  try {
    const { escrowed } = auctionPlaceBid(a.id, ag.principal.addr, topUp);
    const moved = fhe.decrypt(escrowed, ag.principal.addr);
    ag.spent += moved; ag.step++;
    ownEscrows[a.id + ":" + ag.principal.addr] = ag.spent;
    agentLog(`Step ${ag.step}: escrowed +${fmt(moved)} cVEIL (total ${fmt(ag.spent)}). Chain sees handle ${shortHandle(a.escrowOf[ag.principal.addr])} only. ${secsLeft}s left, ${a.bidders.length} sealed bids in play — sizes unknown.`, "act");
    if (moved < topUp) agentLog(`Balance covered only part of the top-up; effective bid is ${fmt(ag.spent)}. Consider minting more cVEIL.`, "warn");
  } catch (e) {
    agentLog(`Bid attempt failed: ${e.message}`, "warn");
  }
  renderAll();
}
function agentStop(silent) {
  const ag = ui.agent;
  if (ag.timer) clearInterval(ag.timer);
  ag.running = false; ag.timer = null;
  $("agentStatus").textContent = "idle"; $("agentStatus").className = "pill pill-off";
  $("agentStartBtn").disabled = false; $("agentStopBtn").disabled = true;
  if (!silent) agentLog("Agent stopped by operator. Escrowed bids stand until settlement.", "sys");
}

/* ════════════════════════ Guided demo ════════════════════════ */
const demo = { active: false, step: -1, auctionId: null, timer: null };
const DEMO_STEPS = [
  {
    title: "1 · Mint confidential money",
    sub: "Carol mints 2,000 test cVEIL. The amount is encrypted in her browser — the chain records only a ciphertext handle and the faucet cap is enforced under FHE.",
    panel: "panel-mint",
    run() { switchAccountSilent("carol"); $("mintAmount").value = 2000; chain.lastFaucetAt[cur().addr] = 0; doMint(); },
  },
  {
    title: "2 · Create a sealed auction",
    sub: "The Seller lists “Guided demo lot” with an encrypted reserve of 500 cVEIL. Bidders cannot see the reserve, probe it, or tell whether it has been met.",
    panel: "panel-create",
    run() {
      switchAccountSilent("seller");
      $("itemLabel").value = "Guided demo lot — sealed treasury tranche";
      $("durationSecs").value = 45; $("reservePrice").value = 500;
      doCreate(); demo.auctionId = ui.selectedAuction;
    },
  },
  {
    title: "3 · The agent bids blind",
    sub: "Carol's agent escalates its escrow toward a 950 cVEIL ceiling. It cannot see rival bids — nobody can. Watch the chain view: handles only, no amounts, no leader.",
    panel: "panel-agent",
    run() {
      switchAccountSilent("carol");
      $("agentAuctionSelect").value = demo.auctionId;
      $("agentMax").value = 950; $("agentBudget").value = 950; $("agentIncrement").value = 35; $("agentInterval").value = 4;
      // A rival sealed bid from Bob so the auction has competition
      try { const r = auctionPlaceBid(demo.auctionId, byId("bob").addr, toMicro(700)); ownEscrows[demo.auctionId + ":" + byId("bob").addr] = fhe.decrypt(r.escrowed, byId("bob").addr); } catch (e) { /* bob may need funds — seeded below */ }
      agentStart();
    },
  },
  {
    title: "4 · Close the auction",
    sub: "The deadline passes and the auction closes. Closing marks exactly three handles publicly decryptable: the winning bid, the winner index and the reserve. Every losing bid stays sealed forever.",
    panel: "panel-auctions",
    run() {
      agentStop(true);
      const a = chain.auctions[demo.auctionId];
      a.endTime = Date.now() - 1000; // demo clock
      doClose(demo.auctionId);
    },
  },
  {
    title: "5 · Decrypt the winner — only the winner",
    sub: "The KMS publicly decrypts the three result handles. Settlement verifies the proof on chain, pays the seller in ciphertext and refunds every loser in ciphertext. Losing amounts are never revealed.",
    panel: "panel-results",
    run() { doDecrypt(demo.auctionId); setTimeout(() => { const a = chain.auctions[demo.auctionId]; if (a.state === "Closed" && a.revealed) doSettle(demo.auctionId); }, 2600); },
  },
  {
    title: "6 · Auditor disclosure, granular by design",
    sub: "Carol grants the Auditor her balance view; the admin grants the aggregate supply view. The Auditor now sees Carol's balance and the total supply — Alice's and Bob's balances stay locked handles. Privacy with accountability.",
    panel: "panel-auditor",
    run() {
      switchAccountSilent("carol"); doGrantBalance();
      switchAccountSilent("seller"); doGrantAggregate();
      switchAccountSilent("auditor"); ui.supplyRevealed = true; renderAll();
    },
  },
];
function switchAccountSilent(id) { ui.current = id; ui.balanceRevealed = false; renderAll(); }
function demoShow(i) {
  demo.step = i;
  const s = DEMO_STEPS[i];
  $("captionBar").hidden = false;
  $("captionStep").textContent = `Guided demo · Step ${i + 1} / ${DEMO_STEPS.length}`;
  $("captionText").innerHTML = `${s.title}<span class="cap-sub">${s.sub}</span>`;
  $("captionProgressFill").style.width = ((i + 1) / DEMO_STEPS.length) * 100 + "%";
  $("captionNext").textContent = i === DEMO_STEPS.length - 1 ? "Finish demo" : "Next step";
  document.querySelectorAll(".panel.highlight").forEach((p) => p.classList.remove("highlight"));
  const panel = $(s.panel);
  if (panel) { panel.classList.add("highlight"); panel.scrollIntoView({ behavior: "smooth", block: "center" }); }
  s.run();
  clearTimeout(demo.timer);
  if (i < DEMO_STEPS.length - 1) demo.timer = setTimeout(() => demoShow(i + 1), i === 2 ? 14000 : 7000);
}
function demoStart() {
  demo.active = true; demo.auctionId = null;
  toast("Guided demo started", "Six steps: mint → create → agent bids → close → decrypt winner → auditor disclosure. Use Next step to move faster.");
  demoShow(0);
}
function demoExit() {
  demo.active = false; clearTimeout(demo.timer);
  $("captionBar").hidden = true;
  document.querySelectorAll(".panel.highlight").forEach((p) => p.classList.remove("highlight"));
  agentStop(true);
  toast("Demo finished", "The desk is yours. Everything you saw ran against the mock FHE engine with the exact contract semantics — deploy to BSC testnet and the same UI flow runs on Zama FHE.");
}

/* ════════════════════════ Wiring ════════════════════════ */
$("mintBtn").addEventListener("click", doMint);
$("createBtn").addEventListener("click", doCreate);
$("bidBtn").addEventListener("click", doBid);
$("decryptBalanceBtn").addEventListener("click", () => { ui.balanceRevealed = !ui.balanceRevealed; renderWallet(); });
$("grantBalanceBtn").addEventListener("click", doGrantBalance);
$("grantAggregateBtn").addEventListener("click", doGrantAggregate);
$("decryptSupplyBtn").addEventListener("click", doDecryptSupply);
$("agentStartBtn").addEventListener("click", agentStart);
$("agentStopBtn").addEventListener("click", () => agentStop(false));
$("bidAuctionSelect").addEventListener("change", (e) => { ui.selectedAuction = Number(e.target.value); renderAuctions(); renderBid(); });
$("agentAuctionSelect").addEventListener("change", (e) => { ui.selectedAuction = Number(e.target.value); $("bidAuctionSelect").value = ui.selectedAuction; renderAuctions(); renderBid(); });
$("guidedBtn").addEventListener("click", demoStart);
$("captionNext").addEventListener("click", () => { if (demo.step >= DEMO_STEPS.length - 1) demoExit(); else demoShow(demo.step + 1); });
$("captionExit").addEventListener("click", demoExit);

// Live countdowns + cooldown refresh (1s tick, cheap partial re-render)
setInterval(() => {
  document.querySelectorAll("[data-countdown]").forEach((el) => {
    const a = chain.auctions[+el.dataset.countdown];
    if (a) { el.textContent = countdownText(a); el.classList.toggle("done", a.state === "Open" && Date.now() >= a.endTime); }
  });
  // Re-render auction cards once when an open auction crosses its deadline
  const crossed = chain.auctions.some((a) => a.state === "Open" && Date.now() >= a.endTime && !a._crossed);
  if (crossed) { chain.auctions.forEach((a) => { if (a.state === "Open" && Date.now() >= a.endTime) a._crossed = true; }); renderAuctions(); renderBid(); }
  renderWallet();
}, 1000);

/* ════════════════════════ Pre-seeded demo scenario ════════════════════════ */
(function seed() {
  SEEDING = true;
  // Fund the desk (bypass cooldown for seeding only, then reset clocks)
  const fund = (id, amt) => { chain.lastFaucetAt[byId(id).addr] = 0; tokenMint(byId(id).addr, toMicro(amt)); chain.lastFaucetAt[byId(id).addr] = 0; };
  fund("seller", 5000); fund("alice", 3000); fund("bob", 3000); fund("carol", 1500);
  // One live auction with two sealed bids — Alice secretly leads (620 > 580),
  // but the UI, the chain view and every rival see only handles.
  const a = auctionCreate(byId("seller").addr, "Confidential treasury lot #1", 180, toMicro(500));
  const r1 = auctionPlaceBid(a.id, byId("alice").addr, toMicro(620));
  ownEscrows[a.id + ":" + byId("alice").addr] = fhe.decrypt(r1.escrowed, byId("alice").addr);
  const r2 = auctionPlaceBid(a.id, byId("bob").addr, toMicro(580));
  ownEscrows[a.id + ":" + byId("bob").addr] = fhe.decrypt(r2.escrowed, byId("bob").addr);
  ui.selectedAuction = a.id;
  emit("DeskReady", `scenario=seeded · auction=0 "Confidential treasury lot #1" · sealedBids=2 · leader=ENCRYPTED`);
  SEEDING = false;
})();

renderAll();
