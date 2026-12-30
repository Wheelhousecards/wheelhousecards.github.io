// Staff app: consignors, listings, batches, imports and bulk edits, all synced live through Firestore.
import { db, logout } from "./firebase.js?v=20261230175349";
import {
  collection, doc, onSnapshot, getDoc, getDocs, query, where, orderBy, limit,
  writeBatch, runTransaction, setDoc, updateDoc, deleteDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  $, esc, money, PLAT, STAT, isAuctionNo, pad6, plural, isSold, detect, normGrade, gradeHtml, timeLeft,
  fmtDay, today, thumbsHtml, shrink, createLightbox, mountDashboard, PAYM, payLine, owedFor,
  isLot, lotLine, cardDetailHtml, createModal, loadFullPhoto, cardPayout,
  isDropoff, ITEM_STAT, dropoffSummary, itemShare, itemPct, shareText, cardSplit, splitLine, splitOf, askMinText,
  statementHtml, monthLabel, monthKey, monthEnd, lastMonthKey, auctionOver, soldCompsUrl
} from "./ui.js?v=20261230175349";
import { setupGate, gateMarkup } from "./gate.js?v=20261230175349";
import { emailSend, contact } from "./firebase-config.js?v=20261230175349";
import { layout, rateNotes, btn, small, box, stmtTable, cardList, questions, textNotes } from "./mail.js?v=20261230175349";

/* ---------- state ---------- */
// Cards still in play (being curated, live, sold-unpaid, unsold) stay synced live. Paid-out and returned
// cards (thousands from the old system) load only when needed, so the app stays inside Firestore's free daily reads.
// "removed" is a recycle bin: removed cards can be restored until they're deleted for good.
const ACTIVE = ["curating", "awaitprice", "live", "pending", "sold", "unsold"], PAST = ["paid", "returned", "removed", "archived"];
const S = { pool: [], imports: [], customers: [], active: [], hist: null, batches: [], staff: [], notes: {}, counters: {}, _all: null };
// S.all includes removed cards (for the Removed tab, restores and SKU checks); S.listings leaves them out.
Object.defineProperty(S, "all", { get() {
  if (!S._all) {
    if (!S.hist) S._all = S.active;
    else { const m = new Map(S.hist.map(l => [l.id, l])); S.active.forEach(l => m.set(l.id, l)); S._all = [...m.values()]; }
    S._live = S._all.filter(l => l.status !== "removed" && l.status !== "archived");
  }
  return S._all;
} });
Object.defineProperty(S, "listings", { get() { S.all; return S._live; } });
let histUnsub = null, histReady = null;
function loadHistory() {
  if (histReady) return histReady;
  histReady = new Promise(res => {
    histUnsub = onSnapshot(query(col("listings"), where("status", "in", PAST)), s => {
      S.hist = s.docs.map(d => ({ id: d.id, ...d.data() })); S._all = null; res(); render();
    }, e => { console.error(e); res(); });
    unsubs.push(histUnsub);
  });
  return histReady;
}
const custHist = new Map();
const ui = { view: "play", section: "all", mode: "staff", cv: "", sel: new Set(), visible: [], sort: "sku" };
// Auction # sort key: WA253 / 253 → 253; Vault, BIN and blank sort last.
const aucNum = l => { const m = (l.format !== "bin" && (l.period || "").match(/^(?:wa)?\s*(\d+)$/i)); return m ? +m[1] : -1; };
let me = "", unsubs = [], ready = new Set();
const custById = id => S.customers.find(c => c.id === id);
// Wheelhouse's own cards live under one house consignor (WH-00): tracked like any card, never paid out or emailed.
const isHouse = c => !!(c && (c.house || c.code === "WH-00"));
const houseCust = () => S.customers.find(isHouse);
async function ensureHouse() {
  const h = houseCust(); if (h) return h.id;
  const ref = doc(col("customers"));
  await setDoc(ref, { name: "Wheelhouse Inventory", code: "WH-00", house: true, email: "", phone: "", payMethod: "", payTo: "", mailing: "", payable: 0, createdAt: serverTimestamp(), createdBy: me });
  return ref.id;
}
const batchById = id => S.batches.find(b => b.id === id);
const emailOf = id => custById(id)?.email || "";
const maxSku = () => S.all.reduce((m, l) => Math.max(m, parseInt(l.sku, 10) || 0), 0);
const maxBatchNo = () => S.batches.reduce((m, b) => Math.max(m, parseInt(String(b.id).replace(/\D/g, ""), 10) || 0), 0);
// Next SKU = one past the highest SKU any card actually has (S.topSku is read from the database, removed cards included).
// The counter guards against two people saving at once; a counter left ahead by deleted cards is pulled back down.
const nextSku = () => pad6(Math.max(S.topSku || 0, maxSku()) + 1);
async function syncSkuCounter() {
  try {
    const top = await getDocs(query(collection(db, "listings"), orderBy("sku", "desc"), limit(1)));
    const n = top.empty ? 0 : parseInt(top.docs[0].data().sku, 10) || 0;
    S.topSku = Math.max(S.topSku || 0, n);
    const ref = doc(db, "meta", "counters");
    await runTransaction(db, async tx => { const c = await tx.get(ref); const cur = c.exists() ? (c.data().sku || 0) : 0; if (cur > n) tx.set(ref, { sku: n }, { merge: true }); });
    if (!$("#a-sku").dataset.manual) $("#a-sku").value = nextSku();
  } catch (e) { console.error(e); }
}
const now = () => new Date().toISOString();

const views = ["gate", "loading", "denied", "staff", "cust"];
const show = v => views.forEach(id => { $("#" + id).hidden = id !== v; });
// New tabbed layout (staff-new.html): the same panels, split into Today / Intake / Cards / Consignors / Payouts / Tools.
const TABS = document.body.dataset.layout === "tabs";
function setTab(t, keepScroll) {
  if (!TABS || !document.querySelector(`[data-pane="${t}"]`)) return;
  document.querySelectorAll("[data-pane]").forEach(p => { p.hidden = p.dataset.pane !== t; });
  document.querySelectorAll("#apptabs [data-tab]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.tab === t)));
  ui.tab = t; try { localStorage.setItem("wh-staff-tab", t); } catch (e) {}
  if (!keepScroll) window.scrollTo(0, 0);
}
// Show a panel or element: switches to its tab first in the tabbed layout, then scrolls to it.
function reveal(el, opts = { block: "start" }) {
  if (!el) return;
  const pane = el.closest && el.closest("[data-pane]");
  if (TABS && pane && pane.hidden) setTab(pane.dataset.pane, true);
  const fold = el.closest && el.closest("details"); if (fold && !fold.open) fold.open = true;
  if (ui.mode !== "staff" && $("#m-staff")) $("#m-staff").click();
  el.scrollIntoView(opts);
}

/* ---------- Firestore helpers ---------- */
const col = name => collection(db, name);
async function reserve(field, n, floor) {
  if (field === "sku") await syncSkuCounter();
  const ref = doc(db, "meta", "counters");
  return runTransaction(db, async tx => {
    const s = await tx.get(ref);
    const cur = s.exists() ? (s.data()[field] || 0) : 0;
    const start = Math.max(cur, floor) + 1;
    tx.set(ref, { [field]: start + n - 1 }, { merge: true });
    return start;
  });
}
async function bump(field, value) {
  const ref = doc(db, "meta", "counters");
  await runTransaction(db, async tx => {
    const s = await tx.get(ref);
    const cur = s.exists() ? (s.data()[field] || 0) : 0;
    if (value > cur) tx.set(ref, { [field]: value }, { merge: true });
  });
}
// ops: [["set"|"update"|"delete", ref, data]]
async function commit(ops) {
  // When a card changes owner, its photo has to follow so the new owner can open it.
  const fix = new Map();
  ops.forEach(([t, ref, data]) => {
    if (t !== "update" || !data || !("custEmail" in data)) return;
    const l = S.listings.find(x => x.id === ref.id);
    [l?.photo, ...(l?.photos || [])].filter(p => p?.id && !fix.has(p.id)).forEach(p => fix.set(p.id, ["update", doc(db, "photos", p.id), { cust: data.cust ?? l.cust ?? "", custEmail: data.custEmail }]));
  });
  ops = [...ops, ...fix.values()];
  for (let i = 0; i < ops.length; i += 400) {
    const b = writeBatch(db);
    ops.slice(i, i + 400).forEach(([t, ref, data]) => {
      if (t === "set") b.set(ref, data, { merge: true });
      else if (t === "update") b.update(ref, data);
      else b.delete(ref);
    });
    await b.commit();
  }
}
const errText = e => (e?.code || "").includes("permission-denied")
  ? "Your account doesn’t have permission to do that. Ask an owner to check your staff access."
  : "Couldn’t save. Check your connection and try again.";
async function guarded(el, fn) {
  try { return await fn(); }
  catch (e) { console.error(e); if (el) el.textContent = errText(e); return undefined; }
}
const listingRef = id => doc(db, "listings", id);
const upd = (id, data) => ["update", listingRef(id), { ...data, updatedAt: serverTimestamp() }];

/* ---------- auth ---------- */
$("#gate").innerHTML = gateMarkup("Staff sign in", "Use the email that’s on the Wheelhouse staff list. First time here? Choose “Create account” with that email.");
setupGate($("#gate"), async user => {
  unsubs.forEach(u => u()); unsubs = []; ready.clear(); histUnsub = null; histReady = null; S.hist = null; S._all = null; custHist.clear();
  if (!user) { $("#acct").hidden = true; $("#modes").hidden = true; show("gate"); return; }
  me = (user.email || "").toLowerCase();
  $("#acct").hidden = false; $("#acct-email").textContent = me;
  show("loading");
  let ok = false;
  try { ok = (await getDoc(doc(db, "staff", me))).exists(); } catch (e) { ok = false; }
  if (!ok) { $("#denied-msg").textContent = `${me} doesn’t have staff access. Ask an owner to add it under Staff access.`; show("denied"); return; }
  $("#modes").hidden = false;
  listen();
});
$("#logout").addEventListener("click", () => logout());
$("#denied-out").addEventListener("click", () => logout());

function listen() {
  setTimeout(syncSkuCounter, 1500);
  const need = ["customers", "listings", "batches", "staff", "notes"];
  const done = k => { ready.add(k); if (need.every(n => ready.has(n))) { setMode(ui.mode); } };
  const fail = e => { console.error(e); $("#loading").textContent = "Couldn’t load data. Refresh the page to try again."; };
  const sub = (name, key, map) => unsubs.push(onSnapshot(col(name), s => { S[key] = s.docs.map(map); done(key); render(); }, fail));
  sub("customers", "customers", d => ({ id: d.id, ...d.data() }));
  unsubs.push(onSnapshot(query(col("listings"), where("status", "in", ACTIVE)), s => { S.active = s.docs.map(d => ({ id: d.id, ...d.data() })); S._all = null; done("listings"); render(); }, fail));
  sub("batches", "batches", d => ({ id: d.id, ...d.data() }));
  sub("staff", "staff", d => ({ id: d.id, ...d.data() }));
  unsubs.push(onSnapshot(col("batchNotes"), s => { S.notes = Object.fromEntries(s.docs.map(d => [d.id, d.data().notes || ""])); done("notes"); render(); }, fail));
  unsubs.push(onSnapshot(col("meta"), s => {
    const c = s.docs.find(d => d.id === "counters"); S.counters = c ? c.data() : {};
    const pool = s.docs.find(d => d.id === "pcsPool"); S.pool = pool ? (pool.data().rows || []) : [];
    const fa = s.docs.find(d => d.id === "fanAuctions"); S.fanEnds = fa ? (fa.data().ends || {}) : {};
    const sy = s.docs.find(d => d.id === "sync"); S.lastSync = sy ? sy.data() : null;
    const pcs = s.docs.find(d => d.id === "pcsync"); S.lastPcSync = pcs ? pcs.data() : null;
    const se = s.docs.find(d => d.id === "settings"); S.settings = se ? se.data() : {};
    S.imports = s.docs.filter(d => d.id.startsWith("imp-")).map(d => ({ id: d.id, ...d.data() })).sort((a, b) => b.id.localeCompare(a.id));
    render();
  }, () => {}));
}

/* ---------- shell ---------- */
const loadPhoto = async id => { const d = await getDoc(doc(db, "photos", id)); return d.exists() ? d.data().data : null; };
const dash = mountDashboard($("#cust"), `<div class="sel" style="display:grid;gap:4px;width:min(280px,100%)"><label for="cv-pick">Preview as consignor</label><select id="cv-pick"></select></div>`, { loadPhoto, staff: true,
  // Staff can enter a price the customer gave them another way (phone, text, in store).
  askPrice: (id, price, min) => updateDoc(listingRef(id), { askPrice: price, askMin: min, askAt: serverTimestamp(), askBy: me || "", updatedAt: serverTimestamp() }) });
$("#cv-pick").addEventListener("change", e => { ui.cv = e.target.value; try { history.replaceState({ v: "cust", cv: ui.cv }, "", "#customer"); } catch (err) {} render(); });
// Opening a customer page adds a browser history entry, so the browser's back button
// (and the "Back to staff" button) returns to the staff app where you left off.
let staffScroll = 0;
function setMode(m, fromHistory) {
  const was = ui.mode;
  if (m === "cust" && was !== "cust" && !$("#staff").hidden) staffScroll = window.scrollY;
  ui.mode = m;
  $("#m-staff").setAttribute("aria-pressed", m === "staff"); $("#m-cust").setAttribute("aria-pressed", m === "cust");
  $("#back").hidden = m !== "cust";
  show(m); render();
  if (!fromHistory && m === "cust" && was !== "cust") { try { history.pushState({ v: "cust", cv: ui.cv }, "", "#customer"); } catch (err) {} }
  if (m === "cust" && was !== "cust") window.scrollTo(0, 0);
  if (m === "staff" && was === "cust") requestAnimationFrame(() => window.scrollTo(0, staffScroll));
}
function backToStaff() {
  if (history.state && history.state.v === "cust") history.back();
  else setMode("staff");
}
window.addEventListener("popstate", e => {
  if (!ready.has("customers")) return;
  const st = e.state;
  if (st && st.v === "cust") { if (st.cv) ui.cv = st.cv; setMode("cust", true); }
  else if (ui.mode === "cust") setMode("staff", true);
});
if (location.hash === "#customer") { try { history.replaceState(null, "", location.pathname); } catch (err) {} }
$("#m-staff").addEventListener("click", () => { if (ui.mode === "cust") backToStaff(); });
$("#m-cust").addEventListener("click", () => { if (ui.mode !== "cust") setMode("cust"); });
$("#back").addEventListener("click", backToStaff);
function render() {
  if (!["customers", "listings", "batches"].every(k => ready.has(k))) return;
  if (ui.mode === "staff") renderStaff(); else renderCust();
  renderSync(); if (TABS) renderToday();
}
function renderCust() {
  if (!custById(ui.cv)) ui.cv = [...S.customers].sort(byName)[0]?.id || "";
  $("#cv-pick").innerHTML = custOptions(ui.cv);
  const c = custById(ui.cv);
  const id = ui.cv;
  // S.all (not S.listings) so archived cards reach the preview, which counts them without showing them.
  let mine = S.all.filter(l => l.cust === id && l.status !== "removed");
  if (!S.hist && c) {
    // Pull this one customer's past cards so the preview matches what they see.
    if (!custHist.has(id)) { custHist.set(id, null); getDocs(query(col("listings"), where("cust", "==", id))).then(s => { custHist.set(id, s.docs.map(d => ({ id: d.id, ...d.data() }))); if (ui.mode === "cust" && ui.cv === id) renderCust(); }).catch(() => custHist.delete(id)); }
    const h = custHist.get(id);
    if (h) { const m = new Map(h.filter(l => PAST.includes(l.status)).map(l => [l.id, l])); mine.forEach(l => m.set(l.id, l)); mine = [...m.values()]; }
  }
  dash.render({ customer: c, listings: mine, batches: S.batches.filter(b => b.cust === id) });
}
setInterval(() => { const a = document.activeElement; if (!a || !["INPUT", "SELECT", "TEXTAREA"].includes(a.tagName)) render(); }, 60000);

createLightbox(id => {
  if (id.startsWith("L:")) { const l = S.all.find(x => x.id === id.slice(2)); return l && { id: l.id, label: l.title, photos: l.photos || [] }; }
  return batchById(id);
}, async b => Promise.all(b.photos.map(async p => { try { const d = await getDoc(doc(db, "photos", p.id)); return d.exists() ? d.data().data : p.thumb; } catch (e) { return p.thumb; } })));

/* ---------- staff render ---------- */
const byName = (a, b) => a.name.localeCompare(b.name);
// Type-to-search for a consignor <select>: a text box with suggestions sits in its place and drives the hidden select.
function searchable(sel, placeholder) {
  const sl = $(sel), id = sl.id + "-q", list = sl.id + "-list";
  const box = document.createElement("input");
  Object.assign(box, { id, type: "search", placeholder, autocomplete: "off", spellcheck: false });
  box.setAttribute("list", list); box.setAttribute("aria-label", sl.getAttribute("aria-label") + " (type to search)"); box.className = "csearch";
  const dl = document.createElement("datalist"); dl.id = list;
  sl.hidden = true; sl.after(box, dl);
  const pick = final => {
    const t = box.value.trim().toLowerCase(), opts = [...sl.options].filter(o => o.value);
    let o = !t ? null : opts.find(x => x.text.toLowerCase() === t);
    if (!o && t && final) { const m = opts.filter(x => x.text.toLowerCase().includes(t)); if (m.length === 1) o = m[0]; }
    const v = !t ? "" : o ? o.value : null;
    if (v === null || v === sl.value) return;
    sl.value = v; if (o && final) box.value = o.text;
    sl.dispatchEvent(new Event("input", { bubbles: true })); sl.dispatchEvent(new Event("change", { bubbles: true }));
  };
  box.addEventListener("input", () => pick(false));
  box.addEventListener("change", () => pick(true));
  box.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); pick(true); } });
  return () => { // call after the select's options change
    dl.innerHTML = [...sl.options].filter(o => o.value).map(o => `<option value="${esc(o.text)}"></option>`).join("");
    const cur = sl.selectedOptions[0];
    if (document.activeElement !== box) box.value = cur && cur.value ? cur.text : "";
  };
}
let syncFCust = () => {}, syncBfCust = () => {};
function custOptions(sel, withAll) {
  return (withAll ? '<option value="">All consignors</option>' : "") + [...S.customers].sort(byName).map(c => `<option value="${c.id}"${c.id === sel ? " selected" : ""}>${esc(c.name)} · ${esc(c.code)}</option>`).join("");
}
function batchOptions(sel, first) {
  return first + [...S.batches].sort((a, b) => b.id.localeCompare(a.id)).map(b => `<option value="${b.id}"${b.id === sel ? " selected" : ""}>${esc(b.id)} · ${esc(custById(b.cust)?.name || "No customer")} · ${PLAT[b.plat]}</option>`).join("");
}

function renderStaff() {
  if (!$("#a-sku").dataset.manual) $("#a-sku").value = nextSku();
  $("#a-cust").innerHTML = S.customers.length ? custOptions($("#a-cust").value || "") .replace(/^/, '<option value="">Choose…</option>') : '<option value="">Add a consignor first</option>';
  $("#a-batch").innerHTML = batchOptions($("#a-batch").value, '<option value="">No batch</option>');
  renderCustList();
  renderPayouts();
  renderFanAuctions();
  renderSort();
  renderStaffList();
  renderBatches();
  renderLedger();
  if (imp && !importing) renderImport();
  renderImports();
}

function renderCustList() {
  const q = $("#c-q").value.trim().toLowerCase();
  const list = [...S.customers].sort(byName).filter(c => !q || [c.name, c.code, c.email, c.phone, c.payTo, c.company].join(" ").toLowerCase().includes(q));
  const cnt = new Map();
  for (const l of S.listings) { const k = cnt.get(l.cust) || cnt.set(l.cust, { n: 0, live: 0 }).get(l.cust); k.n++; if (l.status === "live") k.live++; }
  $("#custList").innerHTML = list.length ? list.map(c => {
    const k = cnt.get(c.id) || { n: 0, live: 0 }, live = k.live;
    const tot = S.hist ? `${live} live / ${k.n} total` : `${live} live / ${k.n} in play`;
    return `<div class="cust"><span class="code">${esc(c.code)}</span><div style="min-width:0"><div style="font-weight:600"><button class="linkbtn" type="button" data-cust="${c.id}">${esc(c.name)}</button></div><div class="muted" style="font-size:12px;overflow-wrap:anywhere">${esc(c.email || "No email")} · ${esc(c.phone || "No phone")}</div><div class="muted" style="font-size:12px">${c.rate ?? 85}% payout · ${tot}${c.payable ? ` · <span class="need">${money(c.payable)} carried over</span>` : ""}</div><div class="muted" style="font-size:12px;overflow-wrap:anywhere">${payLine(c) ? esc(payLine(c)) : '<span class="need">No payout method</span>'}${c.payNote ? ` · ${esc(c.payNote)}` : ""}</div></div><div class="row" style="gap:6px"><button class="btn ghost sm" type="button" data-edit="${c.id}">Edit</button><button class="btn ghost sm" type="button" data-view="${c.id}">View</button></div></div>`;
  }).join("") : `<div class="empty">${S.customers.length ? "No consignors match that search." : "No consignors yet. Add one below."}</div>`;
}

const skuNum = l => { const n = parseInt(String(l.sku || "").replace(/\D/g, ""), 10); return isNaN(n) ? -1 : n; };
const skuDesc = (a, b) => skuNum(b) - skuNum(a) || String(b.sku || "").localeCompare(String(a.sku || ""));
// Customers who sent an asking price on an Awaiting-price card, newest first: shown at the top of the card list and in the browser tab.
// Each line can be finished right there: list it on Fanatics, then "Mark listed" sets the price, Buy It Now and Live.
function renderAskAlert() {
  const asks = S.all.filter(l => l.status === "awaitprice" && l.askPrice != null).sort((a, b) => String(b.askAt?.seconds ?? b.askAt ?? "").localeCompare(String(a.askAt?.seconds ?? a.askAt ?? "")));
  const box = $("#ask-alert");
  document.title = (asks.length ? `(${asks.length}) ` : "") + "Wheelhouse Consignment Staff";
  // Customers who still owe us a price: one "Email price request" per customer, covering all their Awaiting-price cards.
  const waiting = new Map();
  S.all.filter(l => l.status === "awaitprice" && l.askPrice == null).forEach(l => { const a = waiting.get(l.cust) || waiting.set(l.cust, []).get(l.cust); a.push(l); });
  const waitHtml = waiting.size ? `<div style="display:grid;gap:6px${asks.length ? ";margin-top:6px;padding-top:10px;border-top:1px solid #f0d7a8" : ""}"><b>Waiting on a price from the customer</b>
    <ul class="ask-list">${[...waiting].map(([cid, ls]) => { const c = custById(cid); return `<li>${esc(c?.name || "No consignor")} <span class="code">${esc(c?.code || "")}</span> · ${ls.length} card${ls.length === 1 ? "" : "s"}${ls.some(l => l.askReqAt) ? ` · <span class="muted">asked ${fmtDay(String(ls.map(l => l.askReqAt || "").sort().pop()).slice(0, 10))}</span>` : ""}
      ${c?.email ? `<button class="btn ghost sm" type="button" data-ask-req="${cid}">${ls.some(l => l.askReqAt) ? "Email a reminder" : "Email price request"}</button>` : '<span class="muted">No email on file</span>'}</li>`; }).join("")}</ul></div>` : "";
  box.hidden = !asks.length && !waiting.size; if (box.hidden) { box.innerHTML = ""; return; }
  if (!asks.length) { box.innerHTML = waitHtml; return; }
  box.innerHTML = `<b>${asks.length === 1 ? "A customer sent their asking price" : `${asks.length} customers sent their asking price`}</b>
    <ul class="ask-list">${asks.map(l => `<li data-id="${l.id}"><button class="linkbtn code" type="button" data-open="${l.id}">${esc(l.sku)}</button> · ${esc(custById(l.cust)?.name || "")} · <b>${money(l.askPrice)}</b>${askMinText(l)} · ${esc(l.title.length > 60 ? l.title.slice(0, 58) + "…" : l.title)}
      <span class="ask-go"><input class="ask-url" data-ask-url="${l.id}" type="url" inputmode="url" autocomplete="off" placeholder="Paste the Fanatics link (optional)" value="${esc(l.url || "")}" aria-label="Fanatics listing link for SKU ${esc(l.sku)}">
      <button class="btn sm" type="button" data-ask-live="${l.id}">Mark listed at ${money(l.askPrice)}</button></span></li>`).join("")}</ul>
    <div class="muted" style="font-size:12px">List each card on Fanatics as a Buy It Now at the customer’s price, paste its link, then click <b>Mark listed</b>: it saves the link and sets the price, Buy It Now and Live, and the card drops off this list. The link is optional; you can add it on the card later.</div>` + waitHtml;
}
function priceRequestEmail(c, ls) {
  const first = (c.name || "").split(/\s+/)[0] || "there", n = ls.length;
  const notes = rateNotes(c, ["fan"], { only: "bin" }).filter(x => !/^Proceeds/.test(x));
  const html = note => layout({ greet: `Hi ${first}!`, head: `${n === 1 ? "One of your cards is" : `${n} of your cards are`} ready to list as a Buy It Now. We just need your asking price.`, note,
    body: cardList(ls.map(l => ({ sku: l.sku, title: `${l.title}${l.grade && l.grade !== "Ungraded" ? ` · ${l.grade}` : ""}` })))
      + `<p style="margin:0 0 12px">Sign in to your customer portal, open ${n === 1 ? "the card" : "each card"} and enter your asking price. You can add a minimum offer if you’d take offers, and ${n === 1 ? "the card links" : "each card links"} to what it has recently sold for on eBay.</p>`
      + btn(n === 1 ? "Set your price" : "Set your prices", SITE) + small(`wheelhousecards.github.io/consignment<br>Sign in with this email address (${esc(c.email)}). The first time, choose “Create account” with that same email.`)
      + `<p style="margin:0 0 12px">If it’s easier, just reply to this email with your prices.</p>`,
    notes, foot: [questions()] });
  return { subject: `${first === "there" ? "What" : `${first}, what`} would you like to ask for ${n === 1 ? "your card" : `${n} of your cards`}?`, html, body: [
    `Hi ${first},`, "",
    `We’re getting ready to list ${n === 1 ? "one of your cards" : `${n} of your cards`} as a Buy It Now on Fanatics Collect, and we’d like your asking price${n === 1 ? "" : " for each"}:`, "",
    ...ls.map(l => `- SKU ${l.sku} · ${l.title}${l.grade && l.grade !== "Ungraded" ? ` (${l.grade})` : ""}`), "",
    `To set your price, sign in to your Wheelhouse customer portal at ${SITE}, open ${n === 1 ? "the card" : "each card"} and enter your asking price. You can add a minimum offer if you’d take offers. Each card also links to what it has recently sold for on eBay.`, "",
    `Sign in with this email address (${c.email}). The first time, choose “Create account” with that same email.`, "",
    "If it’s easier, just reply to this email with your prices.", ...textNotes("Please note:", notes), "", "Thanks,", "Wheelhouse"].join("\n") };
}
$("#ask-alert").addEventListener("click", async e => {
  if (e.target.dataset.askReq) {
    const c = custById(e.target.dataset.askReq), ls = S.all.filter(l => l.cust === c?.id && l.status === "awaitprice" && l.askPrice == null).sort((a, b) => (a.sku || "").localeCompare(b.sku || ""));
    if (!c || !ls.length) return;
    openMail(c, null, priceRequestEmail(c, ls), { title: "Price request", out: "#ledger-msg", onSent: () => commit(ls.map(l => upd(l.id, { askReqAt: now() }))) });
    return;
  }
  const id = e.target.dataset.askLive; if (!id) return;
  const l = S.all.find(x => x.id === id); if (!l || l.askPrice == null) return;
  e.target.disabled = true;
  const url = ($(`#ask-alert [data-ask-url="${id}"]`)?.value || "").trim();
  if (url && !/^https?:\/\/\S+\.\S+/.test(url)) { lmsg("That link doesn’t look right. Paste the full Fanatics link (starting with https://) or leave it blank."); e.target.disabled = false; return; }
  const ok = await guarded($("#ledger-msg"), async () => { await commit([upd(l.id, { price: l.askPrice, format: "bin", status: "live", ...(url ? { url } : {}) })]); return true; });
  if (ok) lmsg(`SKU ${l.sku} is Live as a Buy It Now at ${money(l.askPrice)}${url ? " with its Fanatics link" : ""}.${url || l.url ? "" : " Paste its Fanatics link in the Link column when you have it."}`); else e.target.disabled = false;
});
// Bell in the header: everything that needs staff attention, worked out live from the data (nothing to dismiss; items clear when they're done).
function bellItems() {
  const out = [], today = new Date().toISOString().slice(0, 10);
  const asks = S.all.filter(l => l.status === "awaitprice" && l.askPrice != null);
  if (asks.length) out.push({ n: asks.length, title: `${asks.length === 1 ? "A customer" : `${asks.length} customers`} sent an asking price`, list: asks.map(l => ({ id: l.id, text: `${l.sku} · ${custById(l.cust)?.name || ""} · ${money(l.askPrice)}` })), go: "ledger", goText: "List them" });
  const ended = S.all.filter(l => l.plat === "fan" && l.status === "live" && l.format !== "bin" && l.ends && auctionOver(l.ends));
  if (ended.length) out.push({ n: ended.length, title: `${ended.length} Fanatics auction${ended.length === 1 ? "" : "s"} ended`, sub: "Mark each one sold (with the price) or unsold.", list: ended.slice(0, 8).map(l => ({ id: l.id, text: `${l.sku} · ${custById(l.cust)?.name || ""} · ended ${fmtDay(String(l.ends).slice(0, 10))}` })), more: ended.length - 8 });
  const revs = S.all.filter(isDropoff).flatMap(l => (l.items || []).filter(x => x.reversal && !x.reversal.applied && x.reversal.date && (Date.parse(today) - Date.parse(x.reversal.date)) / 864e5 <= 14).map(x => ({ l, x })));
  if (revs.length) out.push({ n: revs.length, title: `${revs.length} sale${revs.length === 1 ? "" : "s"} reversed after payout`, sub: "Absorbed by Wheelhouse unless you choose to deduct it.", list: revs.map(({ l, x }) => ({ id: l.id, text: `${l.sku} · ${custById(l.cust)?.name || ""} · ${x.title.slice(0, 40)} · ${money(x.reversal.amount)}` })) });
  const unsorted = (S.pool || []).filter(r => !r.hidden).length;
  if (unsorted) out.push({ n: 1, title: `${unsorted.toLocaleString()} PC Sportscards card${unsorted === 1 ? "" : "s"} to sort`, sub: "Assign them to each customer’s drop-off SKU.", go: "pcsort", goText: "Sort them" });
  const waitPc = S.active.filter(l => isDropoff(l) && l.plat === "pcs" && l.status !== "removed" && l.expected && (l.items || []).filter(x => x.url).length < l.expected && daysSince(l.dropDate) <= 45);
  if (waitPc.length) out.push({ n: 0, title: `${waitPc.length} PC drop-off${waitPc.length === 1 ? "" : "s"} waiting on PC Sportscards to list cards`, sub: "The morning check matches new PC listings to each drop-off’s photo and adds the eBay links.", list: waitPc.slice(0, 8).map(l => ({ id: l.id, text: `${l.sku} · ${custById(l.cust)?.name || ""} · ${(l.items || []).filter(x => x.url).length} of ${l.expected} listed` })), more: waitPc.length - 8 });
  // Emails JT assesses one by one: 3-day price reminders and 30-day "lower the price?" (each gets its own notification).
  const obAll = outboxItems();
  const rems = obAll.filter(i => i.kind === "Price reminder"), stale = obAll.filter(i => i.kind === "Lower price?");
  if (rems.length) out.push({ n: rems.length, title: `${rems.length === 1 ? "A customer hasn’t" : `${rems.length} customers haven’t`} sent an asking price yet`, sub: "A reminder email is ready. Look it over in Emails to send, then send it or click “Don’t send this one”.", list: rems.slice(0, 8).map(i => ({ id: "", text: `${i.c.name} · ${i.what}` })), more: rems.length - 8, go: "sync", goText: "Open Emails to send" });
  if (stale.length) out.push({ n: stale.length, title: `Buy It Now cards unsold 30+ days for ${stale.length === 1 ? "1 customer" : `${stale.length} customers`}`, sub: "A “lower the price?” email is ready for each. Look them over in Emails to send.", list: stale.slice(0, 8).map(i => ({ id: "", text: `${i.c.name} · ${i.what}` })), more: stale.length - 8, go: "sync", goText: "Open Emails to send" });
  const ob = obAll.length - rems.length - stale.length;
  if (ob) out.push({ n: ob, title: `${ob} customer email${ob === 1 ? "" : "s"} ready to send`, sub: "Receipts and price requests (plus any listed / sold emails while Test mode is on).", go: "sync", goText: "Open Emails to send" });
  if (!S.lastPcSync || daysSince(S.lastPcSync.at) >= 3.5) out.push({ n: 0, title: S.lastPcSync ? "PC sync hasn’t run since " + fmtDay(S.lastPcSync.at.slice(0, 10)) : "PC sync hasn’t run yet", sub: "Click the PC sync bookmark on PC Sportscards’ Consignment page (Wheelhouse account).", go: "sync", goText: "Show me" });
  if (!S.lastSync || daysSince(S.lastSync.at) >= 1.5) out.push({ n: 0, title: S.lastSync ? "Fanatics sync hasn’t run since " + fmtDay(S.lastSync.at.slice(0, 10)) : "Fanatics sync hasn’t run yet", sub: "Click the Fanatics sync bookmark on fanaticscollect.com.", go: "sync", goText: "Show me" });
  if (new Date().getDate() <= 10) {
    const M = lastMonthKey(), due = S.customers.filter(c => !isHouse(c)).map(c => owedFor(c, S.active, { through: monthEnd(M) })).filter(o => o.amount > 0.004);
    if (due.length) out.push({ n: 1, title: `${monthLabel(M)} payouts are due`, sub: `${due.length} consignor${due.length === 1 ? "" : "s"} · ${money(due.reduce((t, o) => t + o.amount, 0))} · pay around the 5th.`, go: "payouts", goText: "Open Payouts" });
  }
  return out;
}
function renderBell() {
  const items = bellItems(), n = items.reduce((t, x) => t + x.n, 0);
  $("#bell").hidden = TABS;
  $("#bell-n").hidden = !n; $("#bell-n").textContent = n > 99 ? "99+" : n;
  $("#bell").setAttribute("aria-label", n ? `Notifications: ${n} need attention` : "Notifications: all caught up");
  $("#bell-panel").innerHTML = `<div class="bell-h">Needs your attention</div>` + (items.length ? items.map(it => `<div class="bell-item">
      <div class="bell-t">${esc(it.title)}</div>${it.sub ? `<div class="muted" style="font-size:12px">${esc(it.sub)}</div>` : ""}
      ${it.list ? `<ul>${it.list.map(x => `<li>${x.id ? `<button class="linkbtn" type="button" data-open="${x.id}">${esc(x.text)}</button>` : esc(x.text)}</li>`).join("")}${it.more > 0 ? `<li class="muted">and ${it.more} more</li>` : ""}</ul>` : ""}
      ${it.go ? `<button class="btn ghost sm" type="button" data-bell-go="${it.go}">${esc(it.goText)}</button>` : ""}</div>`).join("") : '<div class="muted" style="padding:10px 0">All caught up.</div>');
}
const bellClose = () => { $("#bell-panel").hidden = true; $("#bell").setAttribute("aria-expanded", "false"); };
$("#bell").addEventListener("click", e => { e.stopPropagation(); const open = $("#bell-panel").hidden; $("#bell-panel").hidden = !open; $("#bell").setAttribute("aria-expanded", String(open)); });
$("#bell-panel").addEventListener("click", e => {
  const go = e.target.dataset.bellGo; if (go === "sync" && /Emails to send/.test(e.target.textContent)) { bellClose(); openOutbox(); return; }
  if (go) { bellClose(); if (ui.mode !== "staff") $("#m-staff")?.click(); reveal($("#" + go), { behavior: "smooth", block: "start" }); }
  if (e.target.closest("[data-open]")) bellClose();
});
document.addEventListener("click", e => { if (!$("#bell-panel").hidden && !e.target.closest(".bellwrap")) bellClose(); });
document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("#bell-panel").hidden) { bellClose(); $("#bell").focus(); } });

// "Clear filters" shows whenever the card list is filtered, so it's always one click back to every card.
const LEDGER_FILTERS = ["#f-q", "#f-cust", "#f-plat", "#f-st", "#f-batch", "#f-added"];
$("#f-clear").addEventListener("click", () => { LEDGER_FILTERS.forEach(x => { $(x).value = ""; }); document.querySelectorAll(".filters .csearch").forEach(b => { b.value = ""; }); renderLedger(); });
$("#sort-auc").addEventListener("click", () => { ui.sort = ui.sort === "auc" ? "sku" : "auc"; renderLedger(); });
// Click an Auction # in the end-dates panel: show just that auction's cards in the card list, ready to mark sold.
$("#fa-body").addEventListener("click", e => {
  const k = e.target.dataset.auc; if (!k) return;
  LEDGER_FILTERS.forEach(x => { $(x).value = ""; }); document.querySelectorAll(".filters .csearch").forEach(b => { b.value = ""; });
  $("#f-q").value = k; $("#f-plat").value = "fan"; ui.section = "all"; ui.sort = "auc";
  if (ui.view !== "play") setView("play");
  renderLedger(); reveal($("#ledger"), { behavior: "smooth", block: "start" });
  lmsg(`Showing the cards in ${k}. Set each one to Sold and enter its price. “Clear filters” shows every card again.`);
});
function renderLedger() {
  renderAskAlert(); renderBell();
  $("#f-clear").hidden = !LEDGER_FILTERS.some(x => $(x).value);
  const tb = $("#tbody");
  if (tb.contains(document.activeElement) && document.activeElement.tagName !== "BUTTON" && document.activeElement.type !== "checkbox") { tb.dataset.stale = "1"; return; }
  delete tb.dataset.stale;
  const fc = $("#f-cust").value;
  $("#f-cust").innerHTML = custOptions(fc, true).replace("</option>", `</option><option value="__none"${fc === "__none" ? " selected" : ""}>Needs consignor</option>`);
  if (fc && $("#f-cust").value !== fc) $("#f-cust").value = fc;
  syncFCust();
  const fb = $("#f-batch").value;
  $("#f-batch").innerHTML = batchOptions(fb, `<option value="">All batches</option><option value="__nob"${fb === "__nob" ? " selected" : ""}>Not in a batch</option>`);
  const q = $("#f-q").value.trim().toLowerCase(), fp = $("#f-plat").value, fs = $("#f-st").value;
  const view = ui.view, past = view !== "play";
  // Picking a consignor (e.g. from a profile) switches to the section that consignor belongs to.
  if (fc && fc !== "__none" && custById(fc) && ui.section !== "all") ui.section = isHouse(custById(fc)) ? "house" : "cust";
  document.querySelectorAll("#sections [data-s]").forEach(x => x.setAttribute("aria-pressed", x.dataset.s === ui.section));
  const fav = $("#f-added").value, fa = fav === "today" ? new Date(new Date().setHours(0, 0, 0, 0)).toISOString() : fav === "7d" ? new Date(Date.now() - 7 * 864e5).toISOString() : fav === "1h" ? new Date(Date.now() - 36e5).toISOString() : "";
  const loading = past && !S.hist;
  const rows = (loading ? [] : S.all).filter(l =>
    (view === "all" ? l.status !== "removed" : view === "batch" ? l.status !== "removed" && l.status !== "archived" : view === "play" ? !PAST.includes(l.status) : l.status === view) &&
    (ui.section === "all" || (ui.section === "house" ? isHouse(custById(l.cust)) : !isHouse(custById(l.cust)))) &&
    (!fa || (l.added || "") >= fa) &&
    (!fc || (fc === "__none" ? !custById(l.cust) : l.cust === fc)) &&
    (!fp || l.plat === fp) && (!fs || l.status === fs) &&
    (!fb || (fb === "__nob" ? !batchById(l.batch) : l.batch === fb)) &&
    (!q || [l.sku, l.title, l.item, l.grade, l.cert, l.period].join(" ").toLowerCase().includes(q))
  ).sort(ui.sort === "auc" ? (a, b) => aucNum(b) - aucNum(a) || skuDesc(a, b) : skuDesc); // newest SKU first, or by Auction # (newest auction first)
  $("#sort-auc").setAttribute("aria-pressed", ui.sort === "auc"); $("#sort-auc").querySelector("span").textContent = ui.sort === "auc" ? "↓" : "↕";
  const viewName = { play: ui.section === "house" ? "on hand" : "in play", paid: ui.section === "house" ? "sold" : "paid out", returned: "returned", all: "in total", removed: "removed", archived: "archived", batch: "in total" }[view];
  $("#ledger-h").textContent = ui.section === "house" ? "Wheelhouse inventory" : "All consigned cards";
  document.querySelector('#views [data-v="play"]').textContent = ui.section === "house" ? "On hand" : "In play";
  document.querySelector('#views [data-v="paid"]').textContent = ui.section === "house" ? "Sold" : "Paid out";
  if (view === "batch") {
    // Group by batch (newest first); cards without a batch go last.
    const bOrder = new Map([...S.batches].sort((a, b) => (b.recv || "").localeCompare(a.recv || "") || b.id.localeCompare(a.id)).map((b, i) => [b.id, i]));
    rows.sort((a, b) => (bOrder.get(a.batch) ?? 1e9) - (bOrder.get(b.batch) ?? 1e9) || skuDesc(a, b));
  }
  $("#bb-del").hidden = view === "removed" || view === "archived"; $("#bb-restore").hidden = view !== "removed"; $("#bb-purge").hidden = view !== "removed";
  $("#bb-arch").hidden = view !== "paid"; $("#bb-unarch").hidden = view !== "archived";
  // A search that finds nothing here but matches cards in the other section says so.
  const other = q && !rows.length && !loading && ui.section !== "all" ? S.all.filter(l => l.status !== "removed" && (ui.section === "house" ? !isHouse(custById(l.cust)) : isHouse(custById(l.cust))) && [l.sku, l.title, l.item, l.grade, l.cert].join(" ").toLowerCase().includes(q)).length : 0;
  $("#count").textContent = other ? `No matches here · ${other} in ${ui.section === "house" ? "Customer consignments" : "Wheelhouse inventory"}` : loading ? "Loading past cards…" : `${rows.length.toLocaleString()} card${rows.length === 1 ? "" : "s"} ${viewName}` + (view === "paid" && rows.length ? ` · ${money(rows.reduce((s, l) => s + (l.price || 0), 0))} in sales` : "");
  $("#th-price").textContent = view === "paid" ? "Sale / to consignor" : "Price / bid";

  ui.visible = rows.map(l => l.id);
  const custSel = [...S.customers].sort(byName).map(x => `<option value="${x.id}">${esc(x.name)} · ${esc(x.code)}</option>`).join("");
  const shown = rows.slice(0, 500);
  let lastB = null;
  const batchHead = l => {
    if (view !== "batch") return "";
    const key = batchById(l.batch) ? l.batch : "";
    if (key === lastB) return "";
    lastB = key;
    const b = batchById(key), inB = rows.filter(x => (batchById(x.batch) ? x.batch : "") === key);
    const bc = b && custById(b.cust), sold = inB.filter(x => x.status === "sold" || x.status === "paid").length;
    return `<tr class="grp"><td colspan="12">${b ? `<span class="code">${esc(b.id)}</span> · ${bc ? `<button class="linkbtn" type="button" data-cust="${bc.id}">${esc(bc.name)}</button>` : "No customer"} · ${PLAT[b.plat] || ""} · received ${fmtDay(b.recv)}${b.ship ? ` · shipped ${fmtDay(b.ship)}` : " · not shipped"}` : "Not in a batch"} <span class="muted" style="font-weight:400">· ${inB.length} card${inB.length === 1 ? "" : "s"} · ${sold} sold${b?.cards ? ` · ${b.cards} sent` : ""}</span></td></tr>`;
  };
  tb.innerHTML = shown.length ? shown.map(l => {
    const c = custById(l.cust), on = ui.sel.has(l.id);
    if (TABS) return batchHead(l) + ledgerRowRO(l, c, on, custSel);
    return batchHead(l) + `<tr data-id="${l.id}"${on ? ' class="on"' : ""}>
      <td><input type="checkbox" class="sel" aria-label="Select SKU ${esc(l.sku)}"${on ? " checked" : ""}></td>
      <td class="code num"><button class="linkbtn code" type="button" data-open="${l.id}" aria-label="Details for SKU ${esc(l.sku)}">${esc(l.sku)}</button>${l.batch && batchById(l.batch) ? `<div class="cert">${esc(l.batch)}</div>` : ""}</td>
      <td>${c ? `<span class="code">${esc(c.code)}</span> <button class="linkbtn" type="button" data-cust="${c.id}">${esc(c.name)}</button>` : `<select data-f="cust" aria-label="Assign a consignor to SKU ${esc(l.sku)}" style="border-color:var(--paid)"><option value="">Needs consignor…</option>${custSel}</select>`}</td>
      <td><span class="chip ${l.plat}">${l.plat === "fan" ? "Fanatics" : "PCS / eBay"}</span></td>
      <td class="title">${l.photo ? `<img src="${l.photo.thumb}" alt="" style="width:28px;height:28px;object-fit:cover;border-radius:4px;vertical-align:middle;margin-right:6px">` : ""}${esc(l.title)}${isLot(l) ? `<div class="cert">${esc(lotLine(l))}</div>` : ""}${l.item ? `<div class="muted" style="font:12px var(--mono)">#${esc(l.item)}</div>` : ""}</td>
      <td>${gradeHtml(l, true)}</td>
      <td>${isDropoff(l) ? "Auction" : `<select data-f="format" aria-label="Format for SKU ${esc(l.sku)}"><option value="auction"${l.format !== "bin" ? " selected" : ""}>Auction</option><option value="bin"${l.format === "bin" ? " selected" : ""}>Buy It Now</option></select>`}</td>
      <td><input class="price num" type="number" step="0.01" min="0" value="${l.price ?? ""}" data-f="price" aria-label="Price for SKU ${esc(l.sku)}">${l.status === "awaitprice" ? `<div class="cert ${l.askPrice != null ? "ask-in" : ""}">${l.askPrice != null ? `Customer asked ${money(l.askPrice)}${askMinText(l)}` : "Waiting on customer’s price"}</div>` : ""}${l.status === "paid" || l.status === "sold" ? `<div class="cert">${shareText(cardPayout(l, custById(l.cust)), true)} to consignor${l.payout == null && !isDropoff(l) && cardSplit(l, custById(l.cust)) != null ? ` (${cardSplit(l, custById(l.cust))}%)` : ""}</div>` : ""}</td>
      <td class="num">${l.plat === "pcs" || l.plat === "store" ? '<span class="muted" title="No auction numbers here">—</span>' : l.format === "bin" ? '<span class="muted" title="Buy It Now has no auction">—</span>' : `<input class="auction" data-f="period" value="${esc(l.period || "")}" placeholder="Auction #" maxlength="40" spellcheck="false" autocapitalize="characters" aria-label="Auction # for SKU ${esc(l.sku)}">`}${PAST.includes(l.status) || l.status === "sold" ? `<div class="cert">${l.status === "returned" ? "Added" : "Sold"} ${esc(fmtDay((l.soldDate || l.added || "").slice(0, 10)))}</div>` : ""}</td>
      <td>${isDropoff(l) || l.status === "archived" ? `<span class="st ${l.status}"${l.status === "archived" ? ' title="Hidden from the customer. Unarchive it from the Archived tab."' : ""}>${STAT[l.status]}</span>${l.status === "archived" ? '<div class="cert">Hidden from customer</div>' : ""}` : `<select data-f="status" class="stsel s-${l.status}" aria-label="Status for SKU ${esc(l.sku)}">${Object.keys(STAT).filter(k => k !== "removed" && k !== "archived").map(k => `<option value="${k}"${k === l.status ? " selected" : ""}>${STAT[k]}</option>`).join("")}</select>`}</td>
      <td>${l.url ? `<a href="${esc(l.url)}" target="_blank" rel="noopener">Open</a>` : `<input data-f="url" placeholder="Paste link" aria-label="Listing link for SKU ${esc(l.sku)}" style="width:120px">`}</td>
      <td><button class="x" type="button" data-del aria-label="Remove SKU ${esc(l.sku)}">${delOne === l.id ? "Sure?" : "×"}</button></td></tr>`;
  }).join("") + (rows.length > 500 ? `<tr><td colspan="12" class="muted">Showing the first 500 of ${rows.length}. Search or filter to narrow it down.</td></tr>` : "")
    : `<tr><td colspan="12"><div class="empty">${S.listings.length ? "No cards match these filters." : "No cards yet. Add a listing above or import a spreadsheet."}</div></td></tr>`;
  renderBulk();
}
$("#tbody").addEventListener("focusout", () => setTimeout(() => { if ($("#tbody").dataset.stale && !$("#tbody").contains(document.activeElement)) renderLedger(); }, 0));
["#f-q", "#f-cust", "#f-plat", "#f-st", "#f-batch", "#f-added"].forEach(s => $(s).addEventListener("input", renderLedger));
syncFCust = searchable("#f-cust", "All consignors · type to search");
function setView(v) {
  ui.view = v; ui.sel.clear();
  [...$("#views").children].forEach(b => b.setAttribute("aria-pressed", b.dataset.v === v));
  if (v !== "play") loadHistory();
  renderLedger();
}
$("#views").addEventListener("click", e => { const v = e.target.dataset.v; if (v) setView(v); });
// Customer consignments and Wheelhouse's own inventory are kept apart.
document.querySelectorAll("#sections [data-s]").forEach(b => b.addEventListener("click", () => {
  ui.section = b.dataset.s;
  document.querySelectorAll("#sections [data-s]").forEach(x => x.setAttribute("aria-pressed", x === b));
  $("#f-cust").value = ""; syncFCust(); renderLedger();
}));
$("#f-st").addEventListener("change", e => { if (PAST.includes(e.target.value) && ui.view === "play") setView("all"); });
$("#f-q").addEventListener("change", e => { const q = e.target.value.trim().toLowerCase(); if (q && ui.view === "play" && !S.listings.some(l => !PAST.includes(l.status) && [l.sku, l.title, l.cert].join(" ").toLowerCase().includes(q))) { setView("all"); $("#ledger-msg").textContent = "Nothing in play matched, so this shows everything, including paid-out and returned cards."; } });
$("#c-q").addEventListener("input", renderCustList);

/* ---------- add a listing ---------- */
$("#a-url").addEventListener("input", e => {
  const d = detect(e.target.value);
  $("#detect").innerHTML = !e.target.value ? "No link yet? Leave it blank and the card shows as Being curated until you add one." : d ? `Detected <span class="chip ${d.plat}">${PLAT[d.plat]}</span>${d.item ? ` · item <span class="code">#${esc(d.item)}</span>` : ""}` : "Not a Fanatics Collect or eBay link.";
  if (d) $("#a-plat").value = d.plat;
  if (d && d.plat === "pcs") $("#a-format").value = "auction";
  if (d) syncAucField();
});
$("#a-sku").addEventListener("input", e => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6); if (e.target.value) e.target.dataset.manual = "1"; else delete e.target.dataset.manual; });
$("#a-sku").addEventListener("blur", e => { if (e.target.value) e.target.value = pad6(e.target.value); else { delete e.target.dataset.manual; e.target.value = nextSku(); } });
$("#a-grade").addEventListener("input", e => { const raw = normGrade(e.target.value) === "Ungraded"; $("#a-cert").placeholder = raw ? "Optional if ungraded" : "Cert number"; });
const syncAucField = () => { const p = $("#a-plat").value, off = p === "pcs" || p === "store"; $("#a-auction").closest(".f").hidden = off; if (off) $("#a-auction").value = ""; };
$("#a-plat").addEventListener("change", e => { if (e.target.value === "pcs") $("#a-format").value = "auction"; if (e.target.value === "store") $("#a-format").value = "bin"; syncAucField(); });
syncAucField();
$("#a-batch").addEventListener("change", e => { const b = batchById(e.target.value); if (b && !$("#a-cust").value) $("#a-cust").value = b.cust; });
$("#addForm").addEventListener("submit", async e => {
  e.preventDefault();
  const say = t => { $("#detect").textContent = t; };
  const url = $("#a-url").value.trim(), d = url ? detect(url) : null;
  if (url && !d) return say("That link isn’t from Fanatics Collect or eBay. Check the link and try again, or leave it blank until the card is curated.");
  const plat = d ? d.plat : $("#a-plat").value;
  const cust = $("#a-cust").value;
  if (!custById(cust)) return say("Choose the consignor this card belongs to.");
  const manual = !!$("#a-sku").dataset.manual, typed = $("#a-sku").value.trim();
  if (manual) {
    if (!/^\d{6}$/.test(typed)) return say("SKU must be six digits, like 000123.");
    const dup = S.listings.find(l => l.sku === typed);
    if (dup) {
      // Hand back the next free SKU so they can just click Add again.
      delete $("#a-sku").dataset.manual; $("#a-sku").value = nextSku();
      return say(`SKU ${typed} is already used by ${dup.title}${isHouse(custById(dup.cust)) ? " (in Wheelhouse inventory)" : ""}. Switched to the next free SKU, ${$("#a-sku").value}. Click Add listing again.`);
    }
  }
  const grade = normGrade($("#a-grade").value), cert = $("#a-cert").value.trim();
  if (grade !== "Ungraded" && !cert) return say(`Enter the cert number for this ${grade} card, or clear the grade if it’s ungraded.`);
  const cdup = cert && S.listings.find(l => l.cert === cert && (l.status === "live" || l.status === "curating"));
  if (cdup) return say(`Cert ${cert} is already in the system as SKU ${cdup.sku} (${cdup.title}).`);
  const title = $("#a-title").value.trim();
  if (!title) return say("Enter the card name.");
  $("#a-save").disabled = true; say("Saving…");
  await guarded($("#detect"), async () => {
    const sku = manual ? typed : pad6(await reserve("sku", 1, maxSku()));
    if (manual) await bump("sku", parseInt(sku, 10));
    const period = $("#a-auction").value.trim().toUpperCase(), p = parseFloat($("#a-price").value);
    await setDoc(doc(col("listings")), {
      sku, cust, custEmail: emailOf(cust), batch: $("#a-batch").value || "", plat, url, item: d ? d.item : "", title, grade, cert,
      format: $("#a-format").value, price: isNaN(p) ? null : p, ends: endsFor(period, { plat }), ...(period ? { period } : {}),
      status: url || plat === "store" ? "live" : "curating", ...(url || plat === "store" ? { liveAt: now() } : {}), soldDate: "", added: now(), addedBy: me, updatedAt: serverTimestamp()
    });
    ["#a-url", "#a-title", "#a-grade", "#a-cert", "#a-price"].forEach(s => { $(s).value = ""; });
    delete $("#a-sku").dataset.manual;
    // Show the next free SKU right away (the new card may not be in the list yet).
    S.topSku = Math.max(S.topSku || 0, parseInt(sku, 10));
    $("#a-sku").value = nextSku();
    say(`Added as SKU ${sku}. It shows on ${custById(cust).name}’s page as ${url || plat === "store" ? "Live" : "Being curated"}.`);
  });
  $("#a-save").disabled = false;
});

/* ---------- consignors ---------- */
// Codes follow the existing Wheelhouse pattern: initials, dash, number per initials (SA-01, SA-02…).
function nextCode(name, codes) {
  const words = name.replace(/[^A-Za-z\s]/g, " ").trim().split(/\s+/).filter(Boolean);
  const init = (words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] || "XX").slice(0, 2)).toUpperCase().padEnd(2, "X");
  let n = 1, code;
  do { code = `${init}-${String(n++).padStart(2, "0")}`; } while (codes.has(code));
  return code;
}
const PAY_HINT = { venmo: ["Venmo handle", "@their-handle"], paypal: ["PayPal email", "name@email.com"], check: ["Check notes (optional)", "Payable to, if different"], other: ["Payout details", "Cash App, Zelle, store credit…"], "": ["Payout details", "Venmo handle, PayPal email, or other details"] };
function syncPayHint() { const [l, p] = PAY_HINT[$("#c-pay").value]; $("#c-payto-l").textContent = l; $("#c-payto").placeholder = p; }
$("#c-pay").addEventListener("change", syncPayHint);
function fmtPhone(v) {
  const d = String(v || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(v || "").trim();
}
let editingCust = "";
function resetCustForm() {
  editingCust = ""; $("#c-email").required = true; ["#c-name", "#c-email", "#c-phone", "#c-pay", "#c-payto", "#c-mail", "#c-payable", "#c-pcs", "#c-fanpct", "#c-pcsbasis"].forEach(s => { $(s).value = ""; }); $("#c-payable").value = "0"; syncPayHint();
  $("#c-save").textContent = "Add consignor"; $("#c-cancel").hidden = true;
}
$("#c-phone").addEventListener("blur", e => { e.target.value = fmtPhone(e.target.value); });
$("#custForm").addEventListener("submit", async e => {
  e.preventDefault();
  const say = t => { $("#c-msg").textContent = t; };
  const name = $("#c-name").value.trim(), email = $("#c-email").value.trim().toLowerCase(), phone = fmtPhone($("#c-phone").value);
  if (!name) return say("Enter the consignor’s name.");
  const houseEdit = !!editingCust && isHouse(custById(editingCust)); // Wheelhouse Inventory never signs in, so it has no email
  if (!houseEdit && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return say("Enter a valid email. It’s what they use to sign in.");
  const clash = email && S.customers.find(c => c.id !== editingCust && (c.email || "").toLowerCase() === email);
  if (clash) return say(`${email} is already the login for ${clash.name}. Each consignor needs their own email.`);
  if (phone && phone.replace(/\D/g, "").length < 10) return say("Enter a 10-digit phone number, or leave it blank.");
  const r = 100;
  const payMethod = $("#c-pay").value, payTo = $("#c-payto").value.trim(), mailing = $("#c-mail").value.trim();
  if (payMethod === "venmo" && !payTo) return say("Enter their Venmo handle, or set Paid by to Not set.");
  if (payMethod === "paypal" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payTo)) return say("Enter the email address on their PayPal account.");
  if (payMethod === "check" && !mailing) return say("Enter a mailing address for their checks.");
  const pv = parseFloat($("#c-payable").value), payable = isNaN(pv) || pv < 0 ? 0 : Math.round(pv * 100) / 100;
  const pp = $("#c-pcs").value.trim(), pcsPct = pp === "" ? null : parseFloat(pp);
  if (pcsPct != null && (isNaN(pcsPct) || pcsPct < 0 || pcsPct > 100)) return say("PC Sportscards % must be between 0 and 100, or blank for the standard 80%.");
  const fp = $("#c-fanpct").value.trim(), fanPct = fp === "" ? null : parseFloat(fp);
  if (fanPct != null && (isNaN(fanPct) || fanPct < 0 || fanPct > 100)) return say("Fanatics % must be between 0 and 100, or blank for the standard 90% / 100%.");
  const extra = { payMethod, payTo: payMethod === "venmo" && payTo && !payTo.startsWith("@") ? "@" + payTo : payTo, mailing, payable, pcsPct, fanPct, pcsBasis: $("#c-pcsbasis").value || null };
  $("#c-save").disabled = true;
  await guarded($("#c-msg"), async () => {
    if (editingCust) {
      const c = custById(editingCust), id = editingCust, ops = [["update", doc(db, "customers", id), { name, email, phone, rate: r, ...extra, updatedAt: serverTimestamp() }]];
      if (c.email !== email) {
        (await getDocs(query(col("listings"), where("cust", "==", id)))).docs.forEach(d => ops.push(upd(d.id, { custEmail: email })));
        S.batches.filter(b => b.cust === id).forEach(b => ops.push(["update", doc(db, "batches", b.id), { custEmail: email }]));
        const ph = await getDocs(query(col("photos"), where("cust", "==", id)));
        ph.docs.forEach(d => ops.push(["update", d.ref, { custEmail: email }]));
      }
      await commit(ops);
      say(`Saved ${name}.`);
    } else {
      const code = nextCode(name, new Set(S.customers.map(c => c.code)));
      await setDoc(doc(col("customers")), { code, name, email, phone, rate: r, ...extra, since: today(), createdAt: serverTimestamp(), createdBy: me });
      say(`Added ${name} as ${code}.`);
    }
    resetCustForm();
  });
  $("#c-save").disabled = false;
});
$("#c-cancel").addEventListener("click", () => { resetCustForm(); $("#c-msg").textContent = ""; });
$("#custList").addEventListener("click", e => {
  const v = e.target.dataset.view, ed = e.target.dataset.edit;
  if (v) { ui.cv = v; setMode("cust"); return; }
  if (ed) {
    const c = custById(ed); editingCust = ed; $("#c-email").required = !isHouse(c);
    $("#c-name").value = c.name; $("#c-email").value = c.email || ""; $("#c-phone").value = c.phone || ""; 
    $("#c-pay").value = c.payMethod || ""; $("#c-payto").value = c.payTo || ""; $("#c-mail").value = c.mailing || ""; $("#c-payable").value = c.payable || 0; $("#c-pcs").value = c.pcsPct ?? ""; $("#c-fanpct").value = c.fanPct ?? ""; $("#c-pcsbasis").value = c.pcsBasis === "sale" ? "sale" : ""; syncPayHint();
    $("#c-save").textContent = `Save ${c.code}`; $("#c-cancel").hidden = false; $("#c-msg").textContent = ""; $("#c-name").focus();
  }
});

/* ---------- card details (click a SKU) ---------- */
const detail = createModal();
let openCard = "", stmt = null;
const SFIELDS = [
  { k: "item", label: "Item #", re: /item.?(#|id|no|num)|ebay.?(#|id|item)|listing.?(#|id)/i },
  { k: "net", label: "After fees", re: /net|payout|proceeds|after.?fee|consignor/i },
  { k: "date", label: "Date sold", re: /date|sold on|end/i },
  { k: "price", label: "Sale price", re: /sale|sold|price|gross|amount|total/i },
  { k: "title", label: "Card", re: /title|desc|card|name|item/i },
];
function openDetail(id) {
  const l = S.all.find(x => x.id === id); if (!l) return;
  openCard = id; stmt = null;
  if (isDropoff(l)) return openDropDetail(l);
  const c = custById(l.cust), lot = isLot(l) || l.plat === "pcs";
  const v = x => esc(x ?? "");
  detail.open(cardDetailHtml(l, c, { staff: true }) + `
    <form id="d-form" class="form" autocomplete="off" style="border-top:1px solid var(--line);padding-top:14px">
      <div class="f w6"><h3>Edit</h3></div>
      <div class="f w6"><label for="d-title">Card</label><input id="d-title" value="${v(l.title)}"></div>
      ${isDropoff(l) ? "" : `<div class="f"><label for="d-plat">Auction house</label><select id="d-plat">${Object.entries(PLAT).filter(([k]) => k !== "shibe" || k === l.plat).map(([k, n]) => `<option value="${k}"${k === l.plat ? " selected" : ""}>${n}</option>`).join("")}</select></div>`}
      ${isDropoff(l) ? "" : `<div class="f w3"><label for="d-cust">Consignor</label><select id="d-cust">${l.cust && custById(l.cust) ? "" : '<option value="">Needs consignor…</option>'}${custOptions(l.cust)}</select></div>
      <div class="f"><label for="d-status">Status</label><select id="d-status">${Object.keys(STAT).filter(k => k !== "removed" && (k !== "archived" || l.status === "archived")).map(k => `<option value="${k}"${k === l.status ? " selected" : ""}>${STAT[k]}</option>`).join("")}</select></div>
      <div class="f"><label for="d-format">Format</label><select id="d-format"><option value="auction"${l.format !== "bin" ? " selected" : ""}>Auction</option><option value="bin"${l.format === "bin" ? " selected" : ""}>Buy It Now</option></select></div>
      <div class="f"><label for="d-sold">Sold date</label><input id="d-sold" type="date" value="${v(String(l.soldDate || "").slice(0, 10))}"></div>`}
      <div class="f"><label for="d-grade">Grade</label><input id="d-grade" value="${v(l.grade === "Ungraded" ? "" : l.grade)}" placeholder="Ungraded"></div>
      <div class="f"><label for="d-cert">Cert #</label><input id="d-cert" value="${v(l.cert)}" style="font-family:var(--mono)"></div>
      <div class="f"><label for="d-period">${l.plat === "pcs" ? "Payout month" : "Auction / period"}</label><input id="d-period" value="${v(l.period)}" placeholder="${l.plat === "pcs" ? "October 2026" : "WA180"}"></div>
      <div class="f"><label for="d-price">Price / sale</label><input id="d-price" type="number" step="0.01" min="0" value="${l.price ?? ""}"></div>
      <div class="f"><label for="d-payout">Consignor portion</label><input id="d-payout" type="number" step="0.01" min="0" value="${l.payout ?? ""}" placeholder="Uses their split"></div>
      <div class="f"><label for="d-split">Split % for this card</label><input id="d-split" type="number" step="0.5" min="0" max="100" value="${l.split ?? ""}" placeholder="${cardSplit({ ...l, split: null }, c) == null ? "Enter PC %" : `Auto: ${cardSplit({ ...l, split: null }, c)}%`}"></div>
      <div class="f"><label for="d-count">Cards in lot</label><input id="d-count" type="number" step="1" min="0" value="${l.lotCount ?? ""}" placeholder="1"></div>
      <div class="f w6"><label for="d-url">Listing link</label><input id="d-url" value="${v(l.url)}" placeholder="Paste the Fanatics Collect or eBay link"></div>
      <div class="f w6"><div class="row"><button class="btn" type="submit">Save changes</button><span class="detect" id="d-msg" role="status"></span></div></div>
    </form>
    ${photoSection(l)}
    ${lot ? `<div style="display:grid;gap:10px;border-top:1px solid var(--line);padding-top:14px">
      <h3>${l.items?.length ? "Replace the cards in this lot" : "Add the cards in this lot"}</h3>
      <div class="muted" style="font-size:12px">Upload the PC Sportscards statement (CSV or Excel) for ${l.period ? esc(l.period) : "this payout"}. If the file covers more than this consignor, filter it down to their cards first.</div>
      <label class="drop"><input type="file" id="d-file" accept=".csv,.tsv,.txt,.xlsx,.xls"><span id="d-file-t"><b>Choose the statement</b></span></label>
      <div id="d-map" class="map" hidden></div>
      <div id="d-prev" style="font-size:13px"></div>
      <div class="row"><button class="btn" type="button" id="d-items-go" hidden>Save cards to this lot</button></div>
    </div>` : ""}`);
  loadFullPhoto(detail.body, loadPhoto);
}
function openDropDetail(l) {
  const c = custById(l.cust), v = x => esc(x ?? "");
  const bt = l.batch ? batchById(l.batch) : null, sentAt = bt?.receiptAt || l.receiptAt;
  const mailBar = c?.email ? `<div class="row" style="gap:8px;margin-bottom:10px"><button class="btn sm" type="button" id="dx-receipt">${sentAt ? "Resend receipt email" : "Email receipt to customer"}</button><span class="muted" style="font-size:13px">${sentAt ? `Receipt sent ${fmtDay(String(sentAt).slice(0, 10))}` : "Lets them know we have their cards and where to follow them"}</span></div>` : "";
  detail.open(mailBar + cardDetailHtml(l, c, { staff: true }) + `
    <div class="row">${(l.items || []).length ? `<button class="btn ghost sm" type="button" id="dx-back">Move selected cards back to the sorting list</button>` : ""}<span class="detect" id="dx-msg" role="status"></span></div>
    <div style="display:grid;gap:10px;border-top:1px solid var(--line);padding-top:14px">
      <h3>Drop-off photos</h3>
      ${(l.photos || []).length ? `<div class="thumbs">${l.photos.map((p, i) => `<span class="thumb big"><img src="${p.thumb}" alt="Photo ${i + 1}"><button class="rm" type="button" data-drm="${i}" aria-label="Remove photo ${i + 1}">×</button></span>`).join("")}</div>` : ""}
      <label class="drop"><input type="file" id="dx-photos" accept="image/*" multiple><span><b>Add photos</b> or drop them here</span></label>
      <span class="detect" id="dx-pmsg" role="status"></span>
    </div>
    <form id="dx-form" class="form" autocomplete="off" style="border-top:1px solid var(--line);padding-top:14px">
      <div class="f w6"><h3>Edit</h3></div>
      <div class="f"><label for="dx-date">Dropped off</label><input id="dx-date" type="date" value="${v(l.dropDate)}"></div>
      <div class="f"><label for="dx-n">Cards dropped off</label><input id="dx-n" type="number" min="0" step="1" value="${l.expected || ""}"></div>
      <div class="f"><label for="dx-pct">Customer’s %</label><input id="dx-pct" type="number" step="0.5" min="0" max="100" value="${l.split ?? ""}" placeholder="${splitOf(custById(l.cust), "pcsRate")}% (their rate)"></div>
      <div class="f"><label for="dx-basis">% is of</label><select id="dx-basis"><option value="">${custById(l.cust)?.pcsBasis === "net" ? "Their setting: PC’s payout after fees" : "Their setting: the sale price"}</option><option value="sale"${l.basis === "sale" ? " selected" : ""}>The sale price</option><option value="net"${l.basis === "net" ? " selected" : ""}>PC’s payout after fees</option></select></div>
      <div class="f"><label for="dx-batch">PC batch</label><select id="dx-batch"><option value="">No batch</option>${pcsBatches(l.cust).map(b => `<option value="${b.id}"${b.id === l.batch ? " selected" : ""}>Batch ${esc(b.id)}</option>`).join("")}</select></div>
      <div class="f w6"><label for="dx-cust">Customer</label><select id="dx-cust">${custOptions(l.cust)}</select></div>
      <div class="f w6"><div class="row"><button class="btn" type="submit">Save changes</button><span class="detect" id="dx-fmsg" role="status"></span></div></div>
    </form>`);
}
detail.body.addEventListener("submit", async e => {
  if (e.target.id !== "dx-form") return;
  e.preventDefault();
  const l = S.all.find(x => x.id === openCard); if (!l) return;
  const dropDate = $("#dx-date").value || l.dropDate, cust = $("#dx-cust").value;
  const pv = parseFloat($("#dx-pct").value);
  if (!isNaN(pv) && (pv < 0 || pv > 100)) { $("#dx-fmsg").textContent = "The % must be between 0 and 100."; return; }
  const patch = { split: isNaN(pv) ? null : pv, basis: $("#dx-basis").value || null, dropDate, expected: parseInt($("#dx-n").value, 10) || 0, batch: $("#dx-batch").value, title: `PC Sportscards drop-off · ${fmtDay(dropDate)}`, cust, custEmail: emailOf(cust) };
  const ok = await guarded($("#dx-fmsg"), async () => {
    const ops = [upd(l.id, patch)];
    if (cust !== l.cust) (l.photos || []).forEach(p => ops.push(["update", doc(db, "photos", p.id), { cust, custEmail: emailOf(cust) }]));
    await commit(ops); return true;
  });
  if (ok) { Object.assign(l, patch); openDropDetail(l); $("#dx-fmsg").textContent = "Saved."; }
});
// Other PC Sportscards cards in the same batch can share one photo.
const photoMates = l => l.plat === "pcs" && l.batch ? S.listings.filter(x => x.id !== l.id && !isDropoff(x) && x.plat === "pcs" && x.batch === l.batch && x.cust === l.cust) : [];
function photoSection(l) {
  const mates = photoMates(l);
  const note = isLot(l) ? "This photo covers every card in this lot." : l.plat === "fan" ? "Shows on the customer’s page next to this card." : "";
  return `<div style="display:grid;gap:10px;border-top:1px solid var(--line);padding-top:14px">
    <h3>Photo</h3>
    ${note ? `<div class="muted" style="font-size:12px">${note}</div>` : ""}
    <label class="drop"><input type="file" id="d-photo" accept="image/*"><span><b>${l.photo ? "Replace the photo" : "Add a photo"}</b> or drop it here</span></label>
    ${mates.length ? `<label class="itype" style="padding:8px 10px"><input type="checkbox" id="d-photo-all" checked><span>Use this photo for all ${mates.length + 1} PC Sportscards cards in batch <span class="code">${esc(l.batch)}</span></span></label>` : ""}
    <div class="row">${l.photo ? `<button class="btn ghost sm" type="button" id="d-photo-rm">Remove photo${mates.some(x => x.photo?.id === l.photo.id) ? " from this card" : ""}</button>` : ""}<span class="detect" id="d-photo-msg" role="status"></span></div>
  </div>`;
}
async function dropPhotoIfUnused(id, exceptIds) {
  if (!id) return;
  if (S.listings.some(x => !exceptIds.includes(x.id) && x.photo?.id === id)) return;
  try { await deleteDoc(doc(db, "photos", id)); } catch (e) {}
}
function renderStmt() {
  if (!stmt) return;
  $("#d-map").hidden = false;
  if (!$("#d-map").contains(document.activeElement)) $("#d-map").innerHTML = SFIELDS.map(f => `<div class="f"><label for="sm-${f.k}">${f.label}</label><select id="sm-${f.k}" data-k="${f.k}"><option value="-1">Not in file</option>${stmt.headers.map((h, i) => `<option value="${i}"${stmt.map[f.k] === i ? " selected" : ""}>${esc(h)}</option>`).join("")}</select></div>`).join("");
  const m = stmt.map, g = (r, k) => m[k] >= 0 ? String(r[m[k]] ?? "").trim() : "";
  const items = stmt.rows.map(r => {
    const title = g(r, "title"); if (!title) return null;
    const p = g(r, "price"), n = g(r, "net"), d = g(r, "date"), t = Date.parse(d);
    return { title, price: p ? money2(p) : null, ...(n ? { net: money2(n) } : {}), item: g(r, "item").replace(/\.0+$/, ""), date: isNaN(t) ? "" : new Date(t).toISOString() };
  }).filter(Boolean);
  stmt.items = items;
  const gross = items.reduce((s, x) => s + (x.price || 0), 0), net = items.reduce((s, x) => s + (x.net || 0), 0);
  $("#d-prev").innerHTML = items.length ? `<b>${items.length} cards</b> · ${money(gross)} in sales${items.some(x => x.net != null) ? ` · ${money(net)} after fees` : ""}. First few: ${items.slice(0, 3).map(x => esc(x.title)).join("; ")}` : '<span class="act-skip">No cards found. Check which column holds the card name.</span>';
  $("#d-items-go").hidden = !items.length;
  $("#d-items-go").textContent = `Save ${items.length} cards to this lot`;
}
document.addEventListener("click", e => {
  const t = e.target.closest("[data-open]");
  if (t) {
    const fromProfile = profileCust && detail.isOpen && detail.body.contains(t) && !!detail.body.querySelector("[data-pf]");
    openDetail(t.dataset.open);
    const c = custById(profileCust);
    if (fromProfile && c) detail.body.insertAdjacentHTML("afterbegin", `<button class="linkbtn" type="button" data-cust="${c.id}" style="justify-self:start">← Back to ${esc(c.name)}</button>`);
    return;
  }
  const u = e.target.closest("[data-cust]"); if (u) openCustomer(u.dataset.cust);
});

/* ---------- consignor profile (click a consignor's name) ---------- */
let profileCust = "";
const ym = iso => (iso || "").slice(0, 7);
const monthName = k => k ? new Date(k + "-15T12:00:00").toLocaleDateString("en-US", { month: "long", year: "numeric" }) : "No date";
async function cardsOf(id) {
  if (S.hist) return S.listings.filter(l => l.cust === id);
  if (!custHist.get(id)) custHist.set(id, (await getDocs(query(col("listings"), where("cust", "==", id)))).docs.map(d => ({ id: d.id, ...d.data() })));
  const m = new Map(custHist.get(id).map(l => [l.id, l])); S.listings.filter(l => l.cust === id).forEach(l => m.set(l.id, l));
  return [...m.values()].filter(l => l.status !== "removed");
}
async function openCustomer(id) {
  const c = custById(id); if (!c) return;
  profileCust = id;
  detail.open(`<div class="loading">Loading ${esc(c.name)}…</div>`);
  let cards;
  try { cards = await cardsOf(id); } catch (e) { detail.body.innerHTML = `<div class="empty">Couldn’t load ${esc(c.name)}’s cards. Check your connection and try again.</div>`; return; }
  if (profileCust !== id || !detail.isOpen) return;
  renderProfile(c, cards);
}
function renderProfile(c, cards) {
  const o = owedFor(c, cards);
  const singles = cards.filter(l => !isDropoff(l)), drops = cards.filter(isDropoff);
  const count = k => singles.filter(l => l.status === k).length;
  // Every sale, from single cards and from cards inside drop-off SKUs.
  const sales = [
    ...singles.filter(l => l.status === "sold" || l.status === "paid").map(l => ({ date: l.soldDate || l.added, price: l.price || 0, share: cardPayout(l, c) || 0, paid: l.status === "paid", sku: l.sku, id: l.id, title: l.title })),
    ...drops.flatMap(d => (d.items || []).filter(x => x.status === "sold" || x.status === "paid").map(x => ({ date: x.soldDate || d.dropDate, price: x.price || 0, share: itemShare(x, c, d) || 0, paid: x.status === "paid", sku: d.sku, id: d.id, title: x.title }))),
  ];
  const lifetimeGross = sales.reduce((s, x) => s + x.price, 0), lifetimeShare = sales.reduce((s, x) => s + x.share, 0);
  const byMonth = new Map();
  sales.forEach(x => { const k = ym(x.date), e = byMonth.get(k) || byMonth.set(k, { n: 0, gross: 0, share: 0, owed: 0 }).get(k); e.n++; e.gross += x.price; e.share += x.share; if (!x.paid) e.owed += x.share; });
  const months = [...byMonth].sort((a, b) => b[0].localeCompare(a[0]));
  const payouts = [...(c.payouts || [])].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const live = singles.filter(l => l.status === "live"), liveVal = live.reduce((s, l) => s + (l.price || 0), 0);
  const itemsLive = drops.flatMap(d => (d.items || []).filter(x => x.status === "live")).length;
  const batches = S.batches.filter(b => b.cust === c.id || drops.some(d => d.batch === b.id)).sort((a, b) => (b.recv || "").localeCompare(a.recv || ""));
  const row = (k, v) => v ? `<dt>${k}</dt><dd>${v}</dd>` : "";
  const recent = [...cards].sort((a, b) => (b.soldDate || b.added || "").localeCompare(a.soldDate || a.added || ""));
  detail.open(`<div style="display:grid;gap:16px">
    <div><div class="muted" style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;font-weight:600">Consignor <span class="code">${esc(c.code)}</span></div><h2 style="text-transform:none;letter-spacing:0;font-size:28px">${esc(c.name)}</h2>${c.company ? `<div class="muted">${esc(c.company)}</div>` : ""}</div>
    <div class="row" style="gap:8px"><button class="btn sm" type="button" data-pf="edit">Edit details</button><button class="btn ghost sm" type="button" data-pf="view">See their page</button><button class="btn ghost sm" type="button" data-pf="cards">Show their cards in the list</button></div>
    <div class="stats">
      <div class="stat"><span class="k">Owed now</span><span class="v">${money(o.amount)}</span><span class="s">${o.count} sold card${o.count === 1 ? "" : "s"} unpaid${c.payable ? ` · ${money(c.payable)} carried over` : ""}</span></div>
      <div class="stat"><span class="k">Live now</span><span class="v">${live.length + itemsLive}</span><span class="s">${money(liveVal)} asking / bid${drops.length ? ` · ${itemsLive} in PC drop-offs` : ""}</span></div>
      <div class="stat"><span class="k">Lifetime sales</span><span class="v">${money(lifetimeGross)}</span><span class="s">${sales.length} cards sold</span></div>
      <div class="stat"><span class="k">Their share, all time</span><span class="v">${money(lifetimeShare)}</span><span class="s">${payouts.length ? `Last paid ${fmtDay(payouts[0].date)}` : "No payouts logged here yet"}</span></div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px">
      <div style="display:grid;gap:8px"><h3>Contact</h3><dl class="dl">
        ${row("Email", c.email ? `${esc(c.email)}` : '<span class="need">None. They can’t sign in yet.</span>')}
        ${row("Phone", esc(c.phone || "—"))}
        ${row("Consignor since", c.since ? fmtDay(c.since) : "")}
        ${row("Added by", esc(c.addedByName || ""))}
        ${row("Inventory type", esc(c.invType || ""))}
      </dl></div>
      <div style="display:grid;gap:8px"><h3>Payouts</h3><dl class="dl">
        ${row("Paid by", payLine(c) ? `<b>${esc(payLine(c))}</b>${c.payNote ? `<div class="cert">${esc(c.payNote)}</div>` : ""}` : `<span class="need">Not set</span> <button class="linkbtn" type="button" data-pf="edit">Add one</button><div class="cert">The payout email will ask them how they’d like to be paid.</div>`)}
        ${row("Mailing address", esc(c.mailing || ""))}
        ${row("Last emailed", c.notifiedAt ? `${fmtDay(c.notifiedAt.slice(0, 10))}${c.notifiedAmount != null ? ` (${money(c.notifiedAmount)})` : ""}` : "")}
        ${row("Old-system balance", c.balance ? money(c.balance) : "")}
        ${row("Notes", esc(c.payNote || ""))}
      </dl></div>
    </div>
    <div style="display:grid;gap:8px"><h3>Payout history</h3>${payouts.length
      ? `<div class="tbl-wrap"><table class="prev" style="min-width:480px"><thead><tr><th>Date</th><th>Amount</th><th>Cards</th><th>Sent by</th><th>Logged by</th></tr></thead><tbody>${payouts.map(p => `<tr><td class="num">${fmtDay(p.date)}</td><td class="num">${money(p.amount)}</td><td class="num">${p.cards ?? ""}</td><td>${esc(p.method ? (PAYM[p.method] || p.method) + (p.payTo ? ` ${p.payTo}` : "") : "")}</td><td class="muted">${esc(p.by || "")}</td></tr>`).join("")}</tbody></table></div>`
      : `<div class="muted" style="font-size:13px">No payouts have been marked paid in this app yet. Payouts from the old system show below as paid-out months.</div>`}</div>
    <div style="display:grid;gap:8px"><h3>Sales by month</h3>${months.length
      ? `<div class="tbl-wrap" style="max-height:320px;overflow:auto"><table class="prev" style="min-width:480px"><thead><tr><th>Month</th><th>Cards sold</th><th>Sales</th><th>Their share</th><th>Status</th></tr></thead><tbody>${months.map(([k, e]) => `<tr><td>${monthName(k)}</td><td class="num">${e.n}</td><td class="num">${money(e.gross)}</td><td class="num">${money(e.share)}</td><td>${e.owed > 0.004 ? `<span class="st sold">Owed ${money(e.owed)}</span>` : '<span class="st paid">Paid out</span>'}</td></tr>`).join("")}</tbody></table></div>`
      : '<div class="muted" style="font-size:13px">No sales yet.</div>'}</div>
    ${batches.length || drops.length ? `<div style="display:grid;gap:8px"><h3>Batches and drop-offs</h3><div class="staff-mgr">${[
      ...drops.sort((a, b) => (b.dropDate || "").localeCompare(a.dropDate || "")).map(d => { const sm = dropoffSummary(d.items); return `<div class="staff-row"><span><button class="linkbtn code" type="button" data-open="${d.id}">SKU ${esc(d.sku)}</button> PC Sportscards drop-off · ${d.dropDate ? fmtDay(d.dropDate) : ""}${d.batch ? ` · batch ${esc(d.batch)}` : ""}</span><span class="muted">${(d.items || []).length}${d.expected ? ` of ${d.expected}` : ""} cards · ${sm.sold + sm.paid} sold · ${(d.photos || []).length} photos</span></div>`; }),
      ...batches.filter(b => b.cust === c.id).map(b => `<div class="staff-row"><span><span class="code">${esc(b.id)}</span> ${PLAT[b.plat]} · received ${fmtDay(b.recv)}${b.ship ? ` · shipped ${fmtDay(b.ship)}` : " · not shipped"}</span><span class="muted">${b.cards || 0} cards · ${(b.photos || []).length} photos</span></div>`),
    ].join("")}</div></div>` : ""}
    <div style="display:grid;gap:8px"><h3>All cards (${cards.length})</h3>${cards.length
      ? `<div class="tbl-wrap" style="max-height:420px;overflow:auto"><table class="prev" style="min-width:620px"><thead><tr><th>SKU</th><th>Card</th><th>Status</th><th>Auction house</th><th>Price / sale</th><th>Date</th></tr></thead><tbody>${recent.slice(0, 400).map(l => `<tr><td><button class="linkbtn code" type="button" data-open="${l.id}">${esc(l.sku)}</button></td><td class="title">${esc(l.title)}${isLot(l) ? `<div class="cert">${esc(lotLine(l))}</div>` : ""}</td><td><span class="st ${l.status}">${STAT[l.status]}</span></td><td>${PLAT[l.plat] || ""}</td><td class="num">${l.price != null ? money(l.price) : ""}</td><td class="num">${fmtDay((l.soldDate || l.added || "").slice(0, 10))}</td></tr>`).join("")}${recent.length > 400 ? `<tr><td colspan="6" class="muted">Showing the newest 400. Use “Show their cards in the list” to see all ${recent.length}.</td></tr>` : ""}</tbody></table></div>`
      : '<div class="muted" style="font-size:13px">No cards yet.</div>'}</div>
  </div>`);
}
detail.body.addEventListener("click", e => {
  const a = e.target.dataset?.pf; if (!a || !profileCust) return;
  const c = custById(profileCust); if (!c) return;
  detail.close();
  if (a === "view") { ui.cv = c.id; setMode("cust"); }
  if (a === "edit") { $("#c-q").value = ""; renderCustList(); $("#custList").querySelector(`[data-edit="${c.id}"]`)?.click(); reveal($("#custForm"), { block: "center" }); }
  if (a === "cards") { ["#f-q", "#f-plat", "#f-st", "#f-batch", "#f-added"].forEach(x => { $(x).value = ""; }); $("#f-cust").innerHTML = custOptions(c.id, true); $("#f-cust").value = c.id; setView("all"); reveal($("#ledger"), { block: "start" }); }
});
detail.body.addEventListener("submit", async e => {
  if (e.target.id !== "d-form") return;
  e.preventDefault();
  const l = S.all.find(x => x.id === openCard); if (!l) return;
  const num = id => { const x = parseFloat($(id).value); return isNaN(x) ? null : Math.round(x * 100) / 100; };
  const url = $("#d-url").value.trim(), d = url ? detect(url) : null;
  if (url && !d) { $("#d-msg").textContent = "That link isn’t from Fanatics Collect or eBay."; return; }
  const title = $("#d-title").value.trim(); if (!title) { $("#d-msg").textContent = "Enter the card name."; return; }
  const cnt = parseInt($("#d-count").value, 10);
  const patch = { title, grade: normGrade($("#d-grade").value), cert: $("#d-cert").value.trim(), period: $("#d-period").value.trim(), ends: endsFor($("#d-period").value.trim(), l) || (l.plat === "fan" ? "" : l.ends || ""), price: num("#d-price"), payout: num("#d-payout"), split: num("#d-split"), lotCount: isNaN(cnt) ? null : cnt, url, item: d ? d.item : (url ? l.item : "") };
  if (d) patch.plat = d.plat;
  if ($("#d-plat") && $("#d-plat").value !== l.plat) patch.plat = $("#d-plat").value; // picking an auction house by hand wins
  if (patch.plat === "store" && l.status === "curating") patch.status = "live";
  if (url && l.status === "curating") patch.status = "live";
  if ($("#d-cust") && $("#d-cust").value && $("#d-cust").value !== l.cust) { patch.cust = $("#d-cust").value; patch.custEmail = emailOf(patch.cust); }
  if ($("#d-format") && $("#d-format").value !== (l.format === "bin" ? "bin" : "auction")) patch.format = $("#d-format").value;
  if ($("#d-status") && $("#d-status").value !== l.status) patch.status = $("#d-status").value;
  if (patch.status === "live" && l.status !== "live") patch.liveAt = now();
  const sd = $("#d-sold")?.value || "", st = patch.status || l.status;
  if (sd && sd !== String(l.soldDate || "").slice(0, 10)) patch.soldDate = sd;
  else if (["sold", "pending", "paid"].includes(st) && !l.soldDate && !sd) patch.soldDate = now();
  const ok = await guarded($("#d-msg"), async () => { await updateDoc(listingRef(l.id), { ...patch, updatedAt: serverTimestamp() }); return true; });
  if (ok) { Object.assign(l, patch); openDetail(l.id); $("#d-msg").textContent = "Saved."; }
});
detail.body.addEventListener("change", async e => {
  if (e.target.id === "dx-all") { detail.body.querySelectorAll("input.dx").forEach(x => { x.checked = e.target.checked; }); return; }
  if (e.target.id === "dx-photos") {
    const l = S.all.find(x => x.id === openCard); if (!l) return;
    const files = [...e.target.files], msg = $("#dx-pmsg"); if (!files.length) return;
    if ((l.photos || []).length + files.length > 30) { msg.textContent = "A drop-off can hold up to 30 photos."; return; }
    msg.textContent = `Saving ${files.length} photo${files.length === 1 ? "" : "s"}…`;
    const ok = await guarded(msg, async () => {
      const add = [];
      for (const f of files) {
        const full = await fullPhoto(f), thumb = full && await shrink(f, 220, .7);
        if (!full || !thumb) continue;
        const ref = doc(col("photos"));
        await setDoc(ref, { listing: l.id, cust: l.cust || "", custEmail: emailOf(l.cust), data: full, createdAt: serverTimestamp() });
        add.push({ id: ref.id, thumb });
      }
      const photos = [...(l.photos || []), ...add];
      await updateDoc(listingRef(l.id), { photos, updatedAt: serverTimestamp() });
      l.photos = photos; return add.length;
    });
    if (ok != null) { openDropDetail(l); $("#dx-pmsg").textContent = `Added ${ok} photo${ok === 1 ? "" : "s"}.`; }
    return;
  }
  if (e.target.id === "d-photo") {
    const file = e.target.files[0]; if (!file) return;
    const l = S.listings.find(x => x.id === openCard); if (!l) return;
    const msg = $("#d-photo-msg"); msg.textContent = "Preparing photo…";
    const full = await fullPhoto(file), thumb = full && await shrink(file, 220, .7);
    if (!full || !thumb) { msg.textContent = "That file isn’t an image. Choose a JPG or PNG photo."; return; }
    const targets = [l, ...($("#d-photo-all")?.checked ? photoMates(l) : [])];
    msg.textContent = "Saving…";
    const ok = await guarded(msg, async () => {
      const ref = doc(col("photos"));
      await setDoc(ref, { listing: l.id, cust: l.cust || "", custEmail: emailOf(l.cust), data: full, createdAt: serverTimestamp() });
      const photo = { id: ref.id, thumb }, old = [...new Set(targets.map(x => x.photo?.id).filter(Boolean))];
      await commit(targets.map(x => upd(x.id, { photo })));
      targets.forEach(x => { x.photo = photo; });
      for (const id of old) await dropPhotoIfUnused(id, []);
      return targets.length;
    });
    if (ok) { openDetail(l.id); $("#d-photo-msg").textContent = ok > 1 ? `Photo added to ${ok} cards.` : "Photo added."; }
    return;
  }
  if (e.target.id === "d-file") {
    const file = e.target.files[0]; if (!file || !window.XLSX) return;
    const fr = new FileReader();
    fr.onload = () => {
      try {
        const isText = /\.(csv|tsv|txt)$/i.test(file.name);
        const wb = XLSX.read(new Uint8Array(fr.result), { type: "array", raw: isText, cellDates: true });
        const all = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: "" }).map(r => r.map(cellStr));
        const hi = all.findIndex(r => r.filter(Boolean).length >= 2); if (hi < 0) throw new Error("empty");
        const headers = all[hi].map((h, i) => h || `Column ${i + 1}`), map = {}, used = new Set();
        SFIELDS.forEach(f => { const i = headers.findIndex((h, ix) => !used.has(ix) && f.re.test(h)); map[f.k] = i; if (i >= 0) used.add(i); });
        stmt = { headers, rows: all.slice(hi + 1).filter(r => r.some(Boolean)), map };
        $("#d-file-t").innerHTML = `<b>${esc(file.name)}</b> · choose a different file`;
        renderStmt();
      } catch (err) { $("#d-prev").textContent = `Couldn’t read ${file.name}. Save it as .csv or .xlsx and try again.`; }
    };
    fr.readAsArrayBuffer(file);
  }
  const k = e.target.dataset?.k;
  if (k && stmt && e.target.id.startsWith("sm-")) { stmt.map[k] = parseInt(e.target.value, 10); e.target.blur(); renderStmt(); }
});
detail.body.addEventListener("click", async e => {
  if (e.target.id === "dx-all") return;
  if (e.target.id === "dx-receipt") {
    const l = S.all.find(x => x.id === openCard); if (!l) return;
    e.target.disabled = true;
    try { const bt = l.batch ? batchById(l.batch) : null; await openReceipt(bt, { lot: l }); } finally { e.target.disabled = false; }
    return;
  }
  // A cancelled PC sale whose relist can't be matched automatically: staff close it by hand.
  // "Customer was already paid" also records it as a reversal Wheelhouse absorbs, so the customer still sees it as paid.
  if (e.target.dataset.relistDone != null || e.target.dataset.relistPaid != null) {
    const l = S.all.find(x => x.id === openCard); if (!l) return;
    const paid = e.target.dataset.relistPaid != null, i = +(paid ? e.target.dataset.relistPaid : e.target.dataset.relistDone), x = l.items[i];
    if (!x || x.status !== "cancelled" || x.relistedAs) return;
    const extra = paid && !x.reversal ? { reversal: { date: today(), amount: Math.round((itemShare(x, custById(l.cust), l) || 0) * 100) / 100, deduct: false } } : {};
    const items = l.items.map((y, k) => k === i ? { ...y, relistedAs: "manual", relistHandledAt: now(), ...extra } : y);
    const ok = await guarded($("#dx-msg"), async () => { await commit([upd(l.id, dropPatch(items))]); return true; });
    if (ok) { Object.assign(l, dropPatch(items)); openDropDetail(l); $("#dx-msg").textContent = paid ? "Marked as already paid. Wheelhouse absorbs it and keeps the relist." : "Relist marked as handled."; }
    return;
  }
  if (e.target.dataset.rev != null) {
    const l = S.all.find(x => x.id === openCard); if (!l) return;
    const i = +e.target.dataset.rev, x = l.items[i]; if (!x?.reversal || x.reversal.applied) return;
    const items = l.items.map((y, k) => k === i ? { ...y, reversal: { ...y.reversal, deduct: !y.reversal.deduct } } : y);
    const ok = await guarded($("#dx-msg"), async () => { await commit([upd(l.id, dropPatch(items))]); return true; });
    if (ok) { Object.assign(l, dropPatch(items)); openDropDetail(l); $("#dx-msg").textContent = items[i].reversal.deduct ? `${money(x.reversal.amount)} will come off ${custById(l.cust)?.name || "their"}’s next payout.` : "Wheelhouse absorbs this one; nothing comes off their payout."; }
    return;
  }
  if (e.target.id === "dx-back") {
    const l = S.all.find(x => x.id === openCard); if (!l) return;
    const idx = new Set([...detail.body.querySelectorAll("input.dx:checked")].map(x => +x.dataset.i));
    if (!idx.size) { $("#dx-msg").textContent = "Tick the cards to move back first."; return; }
    const back = l.items.filter((_, i) => idx.has(i)), keep = l.items.filter((_, i) => !idx.has(i));
    if (back.some(x => x.status === "paid")) { $("#dx-msg").textContent = "Some of those cards were already paid out, so they can’t move back."; return; }
    const ok = await guarded($("#dx-msg"), async () => {
      await commit([upd(l.id, dropPatch(keep))]);
      const ids = new Set((S.pool || []).map(r => r.pcsId));
      await savePool([...(S.pool || []), ...back.filter(x => !ids.has(x.pcsId))]);
      return true;
    });
    if (ok) { Object.assign(l, dropPatch(keep)); openDropDetail(l); $("#dx-msg").textContent = `Moved ${plural(back.length)} back to the sorting list.`; }
    return;
  }
  const drm = e.target.dataset?.drm;
  if (drm != null) {
    const l = S.all.find(x => x.id === openCard); if (!l) return;
    const p = l.photos[+drm], photos = l.photos.filter((_, i) => i !== +drm);
    const ok = await guarded($("#dx-pmsg"), async () => { await updateDoc(listingRef(l.id), { photos, updatedAt: serverTimestamp() }); if (!S.batches.some(b => (b.photos || []).some(q => q.id === p.id))) { try { await deleteDoc(doc(db, "photos", p.id)); } catch (err) {} } return true; });
    if (ok) { l.photos = photos; openDropDetail(l); }
    return;
  }
  if (e.target.id === "d-photo-rm") {
    const l = S.listings.find(x => x.id === openCard); if (!l?.photo) return;
    const id = l.photo.id;
    const ok = await guarded($("#d-photo-msg"), async () => { await updateDoc(listingRef(l.id), { photo: null, updatedAt: serverTimestamp() }); l.photo = null; await dropPhotoIfUnused(id, [l.id]); return true; });
    if (ok) { openDetail(l.id); $("#d-photo-msg").textContent = "Photo removed."; }
    return;
  }
  if (e.target.id !== "d-items-go" || !stmt?.items?.length) return;
  const l = S.listings.find(x => x.id === openCard); if (!l) return;
  const items = stmt.items.slice(0, 2000);
  const patch = { items, lotCount: items.length };
  const ok = await guarded($("#d-prev"), async () => { await updateDoc(listingRef(l.id), { ...patch, updatedAt: serverTimestamp() }); return true; });
  if (ok) { Object.assign(l, patch); openDetail(l.id); }
});

/* ---------- PC Sportscards sorting and drop-off SKUs ---------- */
const dropPatch = items => { const sm = dropoffSummary(items); return { items, lotCount: items.length, status: sm.status, price: sm.gross || null }; };
async function savePool(rows) {
  // Keep the newest 3,000 so the list stays well under Firestore's 1 MB document limit.
  rows = rows.sort((a, b) => (b.listed || "").localeCompare(a.listed || "")).slice(0, 3000);
  await setDoc(doc(db, "meta", "pcsPool"), { rows, updatedAt: now() });
  S.pool = rows;
}
const psSel = new Set();
// Batches belong to one customer, so only that customer's PC batches are offered.
const pcsBatches = cust => S.batches.filter(b => b.plat === "pcs" && (!cust || b.cust === cust)).sort((a, b) => b.id.localeCompare(a.id));
// The customer's PC Sportscards cards that were entered by hand (not from the export yet), so an export row can be matched to them.
const pcsCardsFor = cust => S.all.filter(l => !isDropoff(l) && l.cust === cust && l.plat === "pcs" && !l.pcsId && l.status !== "removed").sort((a, b) => (b.sku || "").localeCompare(a.sku || ""));
const dropoffsFor = cust => S.all.filter(l => isDropoff(l) && l.cust === cust && l.status !== "removed").sort((a, b) => (b.dropDate || "").localeCompare(a.dropDate || ""));
async function newDropoff({ cust, dropDate, batch, expected = 0, items = [], photos = [] }) {
  const sku = pad6(await reserve("sku", 1, maxSku()));
  const ref = doc(col("listings"));
  await setDoc(ref, {
    kind: "dropoff", sku, cust, custEmail: emailOf(cust), batch: batch || "", plat: "pcs", url: "", item: "",
    title: `PC Sportscards drop-off · ${fmtDay(dropDate)}`, grade: "Ungraded", cert: "", format: "auction",
    dropDate, expected: expected || 0, photos, ends: "", soldDate: "", added: now(), addedBy: me, updatedAt: serverTimestamp(), ...dropPatch(items),
  });
  return { id: ref.id, sku };
}
function renderSort() {
  const rows = S.pool || [];
  const q = $("#ps-q").value.trim().toLowerCase(), st = $("#ps-st").value, day = $("#ps-day").value, hid = $("#ps-hidden").value === "1";
  const days = [...rows.filter(r => !!r.hidden === hid).reduce((m, r) => m.set((r.listed || "").slice(0, 10), (m.get((r.listed || "").slice(0, 10)) || 0) + 1), new Map())].sort((a, b) => b[0].localeCompare(a[0]));
  $("#ps-day").innerHTML = `<option value="">Any listing date</option>` + days.map(([d, n]) => `<option value="${d}"${d === day ? " selected" : ""}>Listed ${d ? fmtDay(d) : "(no date)"} · ${n}</option>`).join("");
  const shown = rows.filter(r => !!r.hidden === hid && (!st || r.status === st) && (!day || (r.listed || "").startsWith(day)) && (!q || [r.title, r.pcsId].join(" ").toLowerCase().includes(q)));
  for (const id of psSel) if (!rows.some(r => r.pcsId === id)) psSel.delete(id);
  const unsorted = rows.filter(r => !r.hidden).length;
  $("#ps-count").textContent = unsorted ? `${unsorted.toLocaleString()} unsorted` : "";
  renderBell();
  $("#pcsort").hidden = !rows.length && !dropoffCount();
  $("#ps-body").innerHTML = shown.length ? shown.slice(0, 600).map(r => `<tr${psSel.has(r.pcsId) ? ' class="on"' : ""}><td><input type="checkbox" class="pss" data-id="${esc(r.pcsId)}"${psSel.has(r.pcsId) ? " checked" : ""} aria-label="Select ${esc(r.title)}"></td><td class="title">${esc(r.title)}<div class="cert">PC #${esc(r.pcsId)}</div></td><td><span class="st ${r.status}">${ITEM_STAT[r.status]}</span></td><td class="num">${r.listed ? fmtDay(r.listed.slice(0, 10)) : ""}</td><td class="num">${r.status === "sold" ? `${money(r.price)}<div class="cert">${money(r.net)} after fees</div>` : ""}</td></tr>`).join("") + (shown.length > 600 ? `<tr><td colspan="5" class="muted">Showing 600 of ${shown.length}. Filter by listing date to narrow it down.</td></tr>` : "")
    : `<tr><td colspan="5"><div class="empty">${rows.length ? "No cards match these filters." : "Nothing to sort. Import the PC Sportscards export to bring in new cards."}</div></td></tr>`;
  const vis = shown.slice(0, 600), k = vis.filter(r => psSel.has(r.pcsId)).length;
  $("#ps-all").checked = vis.length > 0 && k === vis.length; $("#ps-all").indeterminate = k > 0 && k < vis.length;
  $("#ps-bar").hidden = !psSel.size;
  if (psSel.size) {
    $("#ps-n").textContent = `${psSel.size} card${psSel.size === 1 ? "" : "s"} selected`;
    const pc = $("#ps-cust").value;
    if (document.activeElement !== $("#ps-cust")) $("#ps-cust").innerHTML = '<option value="">Choose customer…</option>' + custOptions(pc);
    const cust = $("#ps-cust").value, ps = $("#ps-sku").value;
    if (document.activeElement !== $("#ps-sku")) $("#ps-sku").innerHTML = '<option value="__new">New drop-off SKU</option>' + (cust ? dropoffsFor(cust).map(l => `<option value="${l.id}"${l.id === ps ? " selected" : ""}>Add to SKU ${esc(l.sku)} · ${l.dropDate ? fmtDay(l.dropDate) : ""} · ${(l.items || []).length}${l.expected ? ` of ${l.expected}` : ""} cards</option>`).join("") : "")
      + (cust && pcsCardsFor(cust).length ? `<optgroup label="Their PC cards already on the site">${pcsCardsFor(cust).map(l => `<option value="${l.id}"${l.id === ps ? " selected" : ""}>Match to SKU ${esc(l.sku)} · ${esc(l.title.length > 60 ? l.title.slice(0, 58) + "…" : l.title)}</option>`).join("")}</optgroup>` : "");
    $("#ps-newwrap").hidden = $("#ps-sku").value !== "__new";
    if (!$("#ps-date").value) $("#ps-date").value = today();
    const pb = $("#ps-batch").value;
    if (document.activeElement !== $("#ps-batch")) $("#ps-batch").innerHTML = '<option value="">No batch</option>' + pcsBatches($("#ps-cust").value || "__none").map(b => `<option value="${b.id}"${b.id === pb ? " selected" : ""}>Batch ${esc(b.id)}${b.ship ? ` · shipped ${fmtDay(b.ship)}` : ""}</option>`).join("");
    $("#ps-batch").disabled = $("#ps-sku").value !== "__new";
    const tgt = S.all.find(x => x.id === $("#ps-sku").value);
    $("#ps-go").textContent = $("#ps-sku").value === "__new" ? `Create SKU with ${psSel.size} card${psSel.size === 1 ? "" : "s"}` : tgt && !isDropoff(tgt) ? `Match to SKU ${tgt.sku}` : `Add ${psSel.size} to that SKU`;
    $("#ps-hide").textContent = hid ? "Put back in the list" : "Not consigned";
  }
  // drop-off form selects
  if (document.activeElement !== $("#psn-cust")) $("#psn-cust").innerHTML = '<option value="">Choose customer…</option>' + custOptions($("#psn-cust").value);
  if (document.activeElement !== $("#psn-batch")) { const v = $("#psn-batch").value; $("#psn-batch").innerHTML = '<option value="">No batch</option>' + pcsBatches($("#psn-cust").value || "__none").map(b => `<option value="${b.id}"${b.id === v ? " selected" : ""}>Batch ${esc(b.id)}</option>`).join(""); }
  if (!$("#psn-date").value) $("#psn-date").value = today();
}
const dropoffCount = () => S.all.some(isDropoff);
["#ps-q", "#ps-st", "#ps-day", "#ps-hidden"].forEach(x => $(x).addEventListener("input", () => { if (x === "#ps-hidden") psSel.clear(); renderSort(); }));
$("#ps-body").addEventListener("change", e => { const id = e.target.dataset.id; if (!id) return; e.target.checked ? psSel.add(id) : psSel.delete(id); renderSort(); });
$("#ps-all").addEventListener("change", e => {
  const ids = [...$("#ps-body").querySelectorAll("input.pss")].map(x => x.dataset.id);
  ids.forEach(id => e.target.checked ? psSel.add(id) : psSel.delete(id)); renderSort();
});
["#ps-cust", "#ps-sku", "#psn-cust"].forEach(x => $(x).addEventListener("change", e => { e.target.blur(); renderSort(); }));
$("#ps-clear").addEventListener("click", () => { psSel.clear(); renderSort(); });
$("#ps-hide").addEventListener("click", async () => {
  const hid = $("#ps-hidden").value === "1", n = psSel.size;
  await guarded($("#ps-msg"), async () => {
    await savePool((S.pool || []).map(r => psSel.has(r.pcsId) ? { ...r, hidden: !hid } : r));
    $("#ps-msg").textContent = hid ? `Put ${plural(n)} back in the list.` : `Marked ${plural(n)} as not consigned. Find them under “Show only cards marked not consigned”.`;
    psSel.clear();
  });
  renderSort();
});
$("#ps-go").addEventListener("click", async e => {
  const cust = $("#ps-cust").value, target = $("#ps-sku").value, msg = $("#ps-msg");
  if (!custById(cust)) { msg.textContent = "Choose the customer these cards belong to."; return; }
  const picked = (S.pool || []).filter(r => psSel.has(r.pcsId)); if (!picked.length) return;
  const items = picked.map(({ hidden, ...r }) => r.url ? { ...r, linkedAt: r.linkedAt || now() } : r);
  e.target.disabled = true;
  const res = await guarded(msg, async () => {
    let id, sku, matched = false;
    if (target === "__new") {
      const dropDate = $("#ps-date").value || today();
      ({ id, sku } = await newDropoff({ cust, dropDate, batch: $("#ps-batch").value, items }));
    } else {
      const l = S.all.find(x => x.id === target); id = l.id; sku = l.sku;
      if (isDropoff(l)) await commit([upd(l.id, dropPatch([...(l.items || []), ...items]))]);
      else {
        matched = true;
        // A card entered by hand: keep its SKU, title and photo, and turn it into a drop-off holding the export row(s)
        // so later PC exports keep its status and sale price up to date automatically.
        const photos = [...(l.photo ? [l.photo] : []), ...(l.photos || [])];
        await commit([upd(l.id, { kind: "dropoff", dropDate: l.dropDate || (l.added || "").slice(0, 10) || today(), expected: 0, photos, photo: null, ...dropPatch(items) })]);
      }
    }
    const ids = new Set(items.map(x => x.pcsId));
    await savePool((S.pool || []).filter(r => !ids.has(r.pcsId)));
    return { id, sku, matched };
  });
  e.target.disabled = false;
  if (res) {
    msg.innerHTML = res.matched ? `Matched ${plural(items.length)} to SKU <button class="linkbtn code" type="button" data-open="${res.id}">${esc(res.sku)}</button> for ${esc(custById(cust).name)}. Its status and sale price now update with each PC export.` : `Added ${plural(items.length)} to SKU <button class="linkbtn code" type="button" data-open="${res.id}">${esc(res.sku)}</button> for ${esc(custById(cust).name)}. Open it to add the drop-off photos.`;
    psSel.clear(); $("#ps-sku").value = "__new"; renderSort();
  }
});
// Log a drop-off at intake, before PC Sportscards lists anything.
let psnPending = [];
$("#psn-photos").addEventListener("change", async e => {
  const files = [...e.target.files];
  for (const f of files) { const full = await fullPhoto(f), thumb = full && await shrink(f, 220, .7); if (full && thumb) psnPending.push({ full, thumb }); }
  e.target.value = "";
  $("#psn-pending").innerHTML = psnPending.map((p, i) => `<span class="thumb"><img src="${p.thumb}" alt="Photo ${i + 1}"><button class="rm" type="button" data-rm="${i}" aria-label="Remove photo ${i + 1}">×</button></span>`).join("");
});
$("#psn-pending").addEventListener("click", e => { const i = e.target.dataset.rm; if (i == null) return; psnPending.splice(+i, 1); $("#psn-photos").dispatchEvent(new Event("change")); });
$("#psn-form").addEventListener("submit", async e => {
  e.preventDefault();
  const cust = $("#psn-cust").value, msg = $("#psn-msg");
  if (!custById(cust)) { msg.textContent = "Choose the customer."; return; }
  const res = await guarded(msg, async () => {
    const photos = [];
    for (const p of psnPending) { const ref = doc(col("photos")); await setDoc(ref, { cust, custEmail: emailOf(cust), data: p.full, createdAt: serverTimestamp() }); photos.push({ id: ref.id, thumb: p.thumb }); }
    return newDropoff({ cust, dropDate: $("#psn-date").value || today(), batch: $("#psn-batch").value, expected: parseInt($("#psn-n").value, 10) || 0, photos });
  });
  if (res) {
    msg.innerHTML = `Created SKU <button class="linkbtn code" type="button" data-open="${res.id}">${esc(res.sku)}</button> for ${esc(custById(cust).name)}. When the cards show up in the list above, tick them and choose “Add to SKU ${esc(res.sku)}”.`;
    psnPending = []; $("#psn-pending").innerHTML = ""; $("#psn-n").value = "";
  }
});

/* ---------- payouts ---------- */
const SITE = "https://wheelhousecards.github.io/consignment";
let paidArm = "";
function payoutEmail(c, o) {
  const first = (c.name || "").split(/\s+/)[0] || "there";
  const lines = o.lines.filter(x => !x.held);
  const when = x => x.from && x.from !== x.sold ? `${fmtDay(x.from.slice(0, 10))}–${fmtDay(x.sold.slice(0, 10))}` : x.sold ? fmtDay(x.sold.slice(0, 10)) : "";
  const stmt = [...new Set(lines.map(x => x.plat))].flatMap(g => [PLAT[g] || g, ...lines.filter(x => x.plat === g).map(x => x.kind === "drop"
    ? `- SKU ${x.sku} · ${x.title}: ${x.n} card${x.n === 1 ? "" : "s"} sold ${when(x)} for ${money(x.price)} · you get ${money(x.amt)}`
    : `- SKU ${x.sku} · ${x.title}: sold ${when(x)} for ${money(x.price)}${x.fee ? ` (−${money(x.fee)} fee)` : ""} · you get ${money(x.amt)}`), ""]);
  const label = o.month ? `${monthLabel(o.month, true)} payout` : "payout";
  const body = [
    `Hi ${first},`, "",
    `Your Wheelhouse consignment ${label} is ${money(o.amount)}${o.month ? ` for everything that sold in ${monthLabel(o.month)}` : ""}. Here’s what it covers:`, "",
    ...stmt,
    ...(c.payable ? [`Carried over from your previous balance: ${money(c.payable)}`, ""] : []),
    ...((o.deductions || []).length ? [...o.deductions.map(x => `- ${x.title}: sale reversed by buyer, −${money(x.reversal.amount)}`), ""] : []),
    `Total: ${money(o.amount)}`, "",
    payLine(c) ? `You can expect your payment from Wheelhouse shortly by ${payLine(c)}.` : "How would you like to be paid: Venmo, PayPal or check? Reply with your handle, PayPal email or mailing address.",
    "", `You can see all your cards, sales and payouts anytime at ${SITE}`, "", "Thanks,", "Wheelhouse",
  ].join("\n");
  const plats = [...new Set(lines.map(x => x.plat))], notes = rateNotes(c, plats, { calc: true });
  const rows = plats.flatMap(g => [{ group: PLAT[g] || g }, ...lines.filter(x => x.plat === g).map(x => x.kind === "drop"
    ? { title: `${x.title} · ${x.n} card${x.n === 1 ? "" : "s"} sold`, sku: x.sku, sold: when(x), sale: money(x.price), amt: money(x.amt) }
    : { title: x.title, sku: x.sku, sold: when(x), sale: `${money(x.price)}${x.fee ? `<br><span style="font-size:11px;color:#5b616b">−${money(x.fee)} fee</span>` : ""}`, amt: money(x.amt) })]);
  if (c.payable) rows.push({ title: "Carried over from your previous balance", amt: money(c.payable) });
  (o.deductions || []).forEach(x => rows.push({ title: `${x.title}: sale reversed by buyer`, amt: `−${money(x.reversal.amount)}` }));
  const mon = o.month ? monthLabel(o.month) : "";
  const pay = payLine(c) ? box("You can expect your payment from Wheelhouse shortly", `by ${esc(payLine(c))}`)
    : box("How would you like to be paid?", "Reply to this email with your Venmo handle, PayPal email or a mailing address for a check, and we’ll send your payment.");
  const html = note => layout({ greet: `Good news, ${first}!`, head: `Your ${mon ? mon + " " : ""}consignment payout is ${payLine(c) ? "on its way" : "ready"}.`, big: money(o.amount), note,
    body: (payLine(c) ? "" : pay) + `<p style="margin:0 0 12px">${mon ? `Here’s everything that sold in ${esc(mon)}:` : "Here’s what it covers:"}</p>` + stmtTable(rows, money(o.amount))
      + (payLine(c) ? pay : "") + btn("See your cards and payouts", SITE) + small("wheelhousecards.github.io/consignment"),
    notesTitle: "How this was calculated:", notes, foot: [questions("Questions about this payout?")] });
  const subject = `Your Wheelhouse ${mon ? mon + " " : "consignment "}payout: ${money(o.amount)}${payLine(c) ? "" : " · how would you like to be paid?"}`;
  return { subject, html, body: body.replace(/\n\nThanks,\nWheelhouse$/, () => [...textNotes("How this was calculated:", notes), "", "Thanks,", "Wheelhouse"].join("\n")) };
}
/* Payout email: preview, edit, approve and send from here. Sends through EmailJS when it's set up. */
const mailBox = createModal();
const canSend = () => !!(emailSend.serviceId && emailSend.templateId && emailSend.publicKey);
function openMail(c, o, m, { title = "Payout email", photo = null, onSent = null, out = "#p-msg" } = {}) {
  mailBox.open(`<div style="display:grid;gap:12px">
    <h2>${esc(title)} to ${esc(c.name)}</h2>
    <div class="f"><label>To</label><div class="code">${esc(c.email)}</div></div>
    <div class="f"><label for="pm-subj">Subject</label><input id="pm-subj" value="${esc(m.subject)}"></div>
    ${m.html ? `<div class="f"><label for="pm-note">Personal note <span class="muted">(optional, appears near the top)</span></label><textarea id="pm-note" rows="2" style="font:inherit;padding:8px 10px;border:1px solid #ccc;border-radius:6px;width:100%;box-sizing:border-box" placeholder="e.g. Great meeting you at Wayne on Saturday!"></textarea></div>
    <div class="f"><label>Preview</label><iframe id="pm-prev" title="Email preview" style="width:100%;height:440px;border:1px solid #ccc;border-radius:6px;background:#e9ebee"></iframe></div>
    <details><summary class="muted" style="cursor:pointer;font-size:13px">Plain-text version</summary>` : ""}
    <div class="f"><label for="pm-body">${m.html ? "Plain text (used by “Open in email app”, and as a backup)" : "Message"}</label><textarea id="pm-body" rows="14" style="font:inherit;padding:10px;border:1px solid #ccc;border-radius:6px;width:100%;box-sizing:border-box">${esc(m.body)}</textarea></div>${m.html ? "</details>" : ""}
    ${photo ? `<div class="f"><label>${emailSend.attachments ? "Attached photo" : "Drop-off photo (not attached)"}</label><img src="${photo}" alt="Receipt photo" style="max-width:240px;border-radius:6px;border:1px solid #ddd">${emailSend.attachments ? "" : '<span class="muted" style="font-size:13px">Photo attachments need a paid EmailJS plan, so this email goes without it. The customer can see their drop-off photos in their portal.</span>'}</div>` : ""}
    ${canSend() ? "" : '<div class="notice"><b>Sending from the app isn’t set up yet.</b><span>Until it is, “Open in email app” hands this message to your email program.</span></div>'}
    <div class="row">${canSend() ? '<button class="btn" type="button" id="pm-send">Approve and send</button>' : '<button class="btn" type="button" id="pm-open">Open in email app</button>'}<button class="btn ghost" type="button" id="pm-cancel">Cancel</button><span class="detect" id="pm-msg" role="status"></span></div>
  </div>`);
  const body = mailBox.body, val = s => $(s, body).value;
  const note = () => ($("#pm-note", body)?.value || "").trim();
  const text = () => note() ? val("#pm-body").replace(/^(.*?\n\n)/, `$1${note()}\n\n`) : val("#pm-body");
  const prev = () => { const f = $("#pm-prev", body); if (f) f.srcdoc = m.html(note()); };
  prev(); $("#pm-note", body)?.addEventListener("input", prev);
  const logged = onSent || (() => updateDoc(doc(db, "customers", c.id), { notifiedAt: now(), notifiedAmount: Math.round(o.amount * 100) / 100 }));
  $("#pm-cancel", body).addEventListener("click", () => mailBox.close());
  $("#pm-open", body)?.addEventListener("click", async () => {
    location.href = `mailto:${encodeURIComponent(c.email)}?subject=${encodeURIComponent(val("#pm-subj"))}&body=${encodeURIComponent(text())}`;
    mailBox.close(); await guarded($(out), logged); $(out).textContent = `Opened an email to ${c.email} in your email app.${photo ? " Attach the photo yourself; your email app can’t receive it from here." : ""}`;
  });
  $("#pm-send", body)?.addEventListener("click", async e => {
    const btn = e.target, say = t => { $("#pm-msg", body).textContent = t; };
    btn.disabled = true; say("Sending…");
    try {
      const r = await fetch("https://api.emailjs.com/api/v1.0/email/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        service_id: emailSend.serviceId, template_id: emailSend.templateId, user_id: emailSend.publicKey,
        template_params: { to_email: c.email, to_name: c.name, subject: val("#pm-subj"), message: text(), ...(m.html ? { html: m.html(note()) } : {}), reply_to: contact.email, bcc: contact.email, ...(emailSend.attachments ? { photo: photo || "" } : {}) } }) });
      if (!r.ok) throw new Error(await r.text());
      mailBox.close(); await guarded($(out), logged); $(out).textContent = `Sent the email to ${c.name} (${c.email}).`;
    } catch (err) { console.error(err); btn.disabled = false; say("Couldn’t send it. Check your connection and try again, or use Copy message."); }
  });
}
// Batch receipt: sent when a batch is logged, with the drop-off photo attached. Never mentions shipping.
// The free EmailJS plan caps each email at 50 KB, so the photo is shrunk to fit.
async function receiptPhoto(b) {
  const p = (b.photos || [])[0]; if (!p) return null;
  let src = p.thumb;
  try { const d = await getDoc(doc(db, "photos", p.id)); if (d.exists()) src = d.data().data; } catch (e) {}
  const img = await new Promise(res => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); setTimeout(() => res(null), 4000); i.src = src; });
  if (!img || !img.width) return p.thumb;
  try {
    for (const [px, q] of [[900, .6], [750, .55], [600, .5], [480, .45]]) {
      const k = Math.min(1, px / Math.max(img.width, img.height)), cv = document.createElement("canvas");
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      const out = cv.toDataURL("image/jpeg", q);
      if (out.length < 40000) return out;
    }
  } catch (e) {}
  return p.thumb;
}
// Receipt for a batch, or for a drop-off with no batch (pass { lot }).
async function openReceipt(b, { lot = null } = {}) {
  if (lot && !b) b = lotAsBatch(lot);
  const c = custById(b.cust); if (!c?.email) return;
  const photo = await receiptPhoto(b);
  const r = receiptEmail(b, { lot, photo });
  openMail(c, null, r.m, { title: "Receipt email", photo, out: lot ? "#dx-msg" : "#b-msg", onSent: r.onSent });
}
const lotAsBatch = lot => ({ id: "", cust: lot.cust, cards: (lot.items || []).length || lot.expected || 0, recv: lot.dropDate || (lot.added || "").slice(0, 10), plat: lot.plat || "pcs", photos: lot.photos || [] });
// The receipt email itself (also used by the Emails to send list).
function receiptEmail(b, { lot = null, photo = null } = {}) {
  if (lot && !b) b = lotAsBatch(lot);
  const c = custById(b.cust);
  const first = (c.name || "").split(/\s+/)[0] || "there";
  const body = [`Hi ${first},`, "",
    `Thanks for consigning with Wheelhouse. This is your receipt: we received ${b.cards ? `${b.cards} card${b.cards === 1 ? "" : "s"}` : "your cards"} from you on ${fmtDay(b.recv)} (${b.id ? `batch ${b.id}` : `SKU ${lot?.sku || ""}`}), to be sold through ${PLAT[b.plat] || "our auction partners"}.`, "",
    photo && emailSend.attachments ? "A photo of the cards you dropped off is attached for both of our records." : null, photo && emailSend.attachments ? "" : null,
    `You can see every card from this drop-off in your Wheelhouse customer portal: ${SITE}`, "",
    `As each card is listed and sold, the portal shows its status, the sale price and what you’ll receive.${photo || (b.photos || []).length ? " Your drop-off photos are there too." : ""} Please allow some time for curation.`, "",
    `To sign in, use this email address (${c.email}). The first time, choose “Create account” with that same email.`, "",
    "Thanks,", "Wheelhouse"].filter(x => x !== null).join("\n");
  const n = b.cards || 0, ref = b.id ? `batch ${b.id}` : `SKU ${lot?.sku || ""}`, plat = b.plat || "fan";
  const accepted = n ? `${n === 1 ? "1 of your cards" : `${n} of your cards`}` : "your cards";
  const where = plat === "fan" ? "will be listed for sale on <b>Fanatics Collect</b> as soon as possible"
    : plat === "pcs" ? "will be sent to our partner <b>PC Sportscards</b> and listed in their eBay auctions as soon as possible"
    : plat === "store" ? "will be offered for sale in Wheelhouse stores as soon as possible"
    : `will be listed for sale through <b>${esc(PLAT[plat] || "our auction partners")}</b> as soon as possible`;
  const notes = rateNotes(c, [plat], { basis: lot?.basis });
  const hasPhotos = !!(photo || (b.photos || []).length);
  const html = note => layout({ greet: `It’s a great day, ${first}!`, head: `Wheelhouse has accepted ${accepted} into consignment!`, note,
    body: `<p style="margin:0 0 12px">The cards you brought Wheelhouse to consign on ${esc(fmtDay(b.recv))} ${where}. Please allow some time for curation.</p>`
      + `<p style="margin:0 0 12px">You can follow every card in your Wheelhouse customer portal. As each one is listed and sold, you’ll see its status, the sale price and what you’ll receive.${hasPhotos ? " Your drop-off photos are there too." : ""}</p>`
      + btn("View your cards", SITE) + small(`wheelhousecards.github.io/consignment<br>Sign in with this email address (${esc(c.email)}). The first time, choose “Create account” with that same email.`),
    notes, foot: [`Receipt for ${esc(ref)}${n ? ` · ${n} card${n === 1 ? "" : "s"}` : ""} · received ${esc(fmtDay(b.recv))}`, questions()] });
  return { c, m: { subject: `Wheelhouse has accepted ${accepted} into consignment`, html, body: body.replace(/\n\nThanks,\nWheelhouse$/, () => [...textNotes("Please note:", notes), "", `Receipt for ${ref}`, "", "Thanks,", "Wheelhouse"].join("\n")) },
    onSent: () => b.id ? updateDoc(doc(db, "batches", b.id), { receiptAt: now() }) : updateDoc(listingRef(lot.id), { receiptAt: now() }) };
}
/* ---------- Fanatics auction end dates ---------- */
// One end date per Fanatics Auction #, copied onto every card with that # so customers can see it.
const endsFor = (period, l) => (period && (!l || !l.plat || l.plat === "fan") && S.fanEnds?.[String(period).toUpperCase()]) || "";
function renderFanAuctions() {
  const by = new Map();
  S.active.filter(l => l.plat === "fan" && isAuctionNo(l.period) && ["curating", "live"].includes(l.status)).forEach(l => { const k = l.period.toUpperCase(); by.set(k, (by.get(k) || 0) + 1); });
  const keys = [...by.keys()].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  $("#fa-count").textContent = keys.length ? `${keys.length} auction${keys.length === 1 ? "" : "s"}` : "";
  if ($("#fa-body").contains(document.activeElement)) return;
  $("#fa-body").innerHTML = keys.length ? keys.map(k => `<tr data-k="${esc(k)}"><td><button class="linkbtn code" type="button" data-auc="${esc(k)}" title="Show the cards in ${esc(k)} in the card list">${esc(k)}</button></td><td class="num">${by.get(k)}</td>
    <td><input type="date" value="${esc(S.fanEnds?.[k] || "")}" aria-label="End date for auction ${esc(k)}"></td>
    <td>${S.fanEnds?.[k] ? `<span class="muted" style="font-size:12px">Ends ${fmtDay(S.fanEnds[k])}</span>` : '<span class="need" style="font-size:12px">No end date</span>'}</td></tr>`).join("")
    : '<tr><td colspan="4"><div class="empty">No live or curating Fanatics cards have an Auction # yet.</div></td></tr>';
}
$("#fa-body").addEventListener("change", async e => {
  const tr = e.target.closest("tr[data-k]"); if (!tr) return;
  const k = tr.dataset.k, v = e.target.value || "";
  await guarded($("#fa-msg"), async () => {
    const ends = { ...(S.fanEnds || {}) }; if (v) ends[k] = v; else delete ends[k];
    await setDoc(doc(db, "meta", "fanAuctions"), { ends, updatedAt: now() });
    S.fanEnds = ends;
    const cards = S.all.filter(l => l.plat === "fan" && (l.period || "").toUpperCase() === k && l.status !== "removed" && (l.ends || "") !== v);
    if (cards.length) await commit(cards.map(l => upd(l.id, { ends: v })));
    $("#fa-msg").textContent = v ? `Auction ${k} ends ${fmtDay(v)}. Updated ${plural(cards.length)}.` : `Cleared the end date for auction ${k}.`;
  });
  e.target.blur(); renderFanAuctions();
});
/* ---------- "Grab Fanatics links" bookmarklet ----------
   Runs on a Fanatics Collect share page (fanaticscollect.com/share/vault/…) in the user's own browser,
   opens each card's page for its cert #, and downloads a CSV for Import → Fanatics export + links. */
(() => {
  const code = `(async()=>{const q=v=>'"'+String(v).replace(/"/g,'""')+'"',dl=(rows,name)=>{const b=new Blob([rows.join("\\n")],{type:"text/csv"}),a=document.createElement("a");a.href=URL.createObjectURL(b);a.download=name+"-"+new Date().toISOString().slice(0,10)+".csv";document.body.appendChild(a);a.click();a.remove();};
const live=[...new Set([...document.querySelectorAll('a[href*="/weekly/"],a[href*="/premier/"],a[href*="/fixed/"],a[href*="/buy-now/"]')].map(a=>a.href.split("?")[0]))];
if(live.length&&!/\\/share\\/vault\\//.test(location.pathname)){const rows=[["Card","Grade","Cert #","Link","Auction #","Lot","Auction ends","Price","Status","Sold date"].map(q).join(",")];let n=0;
for(const l0 of live){const l="https://www.fanaticscollect.com"+new URL(l0).pathname;let r={};try{const u=(await(await fetch(location.origin+new URL(l).pathname,{credentials:"include"})).text()).replace(/\\\\"/g,'"'),g=re=>(u.match(re)||[])[1]||"";const e=g(/"auctionEndsAt":"([^"]+)"/),st=g(/"status":"(STATUS_[A-Z_]+)"/),sold=/SOLD/.test(st)&&!/UNSOLD/.test(st),cents=re=>{const v=g(re);return v?(+v/100).toFixed(2):""},sd=g(/"collectSales":\\[\\{[^\\]]*?"soldDate":"([^"]+)"/),day=x=>x?new Date(x).toLocaleDateString("en-CA",{timeZone:"America/New_York"}):"";
r=[(g(/<title>([^<]+)/).replace(/ on Fanatics Collect.*$/,"").replace(/ [|].*$/,"").replace(/&#x27;|&#39;/g,"'").replace(/&quot;/g,'"').replace(/&amp;/g,"&")),g(/"name":"Grade","value":"([^"]+)"/),g(/"name":"Certification number","value":"([^"]+)"/),l,g(/"shortName":"([A-Z]+\\d+)"/),g(/"lotString":"[A-Z]+\\d+ Lot: (\\d+)"/),day(e),sold?(/\\/buy-now\\//.test(l)?cents(/"collectSales":\\[\\{[^\\]]*?"soldFor":\\{"__typename":"Money","amountInCents":(\\d+)/):cents(/"currentBid":\\{"__typename":"Money","amountInCents":(\\d+)/)):/\\/buy-now\\//.test(l)?g(/"offers":\\{[^}]*?"price":"?([\\d.]+)/):"",sold?"Sold":/UNSOLD|PASSED|NOT_SOLD/.test(st)?"Unsold":"Live",sold?day(sd||e):""];}catch(x){r=["","","",l,"","","","","",""];}
rows.push(r.map(q).join(","));document.title="Grabbing "+(++n)+" of "+live.length+"…";}
dl(rows,"fanatics-live-links");document.title="Downloaded "+live.length+" cards";return}
const m=location.pathname.match(/\\/share\\/vault\\/([^/]+)/);if(!m){alert("Open Wheelhouse's live Fanatics auctions (or a share link) first, then click this bookmark.");return}
const base="/share/vault/"+m[1]+"/",names={};
document.querySelectorAll('a[href*="/share/vault/"]').forEach(a=>{const id=(a.href.match(/\\/(\\d+)$/)||[])[1],t=a.innerText.trim();if(id&&t&&!/slideshow/i.test(t))names[id]=t;});
const ids=Object.keys(names),rows=[["Card","Grade","Cert #","Link"].map(q).join(",")];
document.title="Grabbing 0 of "+ids.length+"…";let n=0;
for(const id of ids){let g="",c="";try{const d=new DOMParser().parseFromString(await(await fetch(base+id)).text(),"text/html"),t=d.body.innerText;c=(t.match(/Serial Number:\\s*([A-Za-z0-9-]+)/)||[])[1]||"";g=((t.match(/Grade:\\s*([^\\n]+)/)||[])[1]||"").trim();}catch(e){}
rows.push([names[id],g,c,location.origin+base+id].map(q).join(","));document.title="Grabbing "+(++n)+" of "+ids.length+"…";}
dl(rows,"fanatics-links");document.title="Downloaded "+ids.length+" cards";})()`;
  const el = $("#fan-grab"); if (el) { el.href = "javascript:" + encodeURIComponent(code.replace(/\n/g, "")); el.addEventListener("click", e => { e.preventDefault(); $("#fan-grab-msg").textContent = "That’s expected here: drag the button onto your bookmarks bar, then click the bookmark while you’re on the Fanatics page."; });
    $("#fan-grab-copy")?.addEventListener("click", async () => { try { await navigator.clipboard.writeText(el.href); $("#fan-grab-msg").textContent = "Copied. Right-click your bookmarks bar → Add page, name it “Grab Fanatics links”, and paste into the URL box."; } catch (err) { $("#fan-grab-msg").textContent = "Your browser blocked copying. Drag the button instead."; } }); }
})();
const payHold = new Set(), payOpen = new Set();
const payMonth = () => $("#p-month").value || lastMonthKey();
const owedNow = c => ({ ...owedFor(c, S.active, { through: monthEnd(payMonth()), hold: payHold }), month: payMonth() });
$("#p-month").value = lastMonthKey();
$("#p-month").addEventListener("change", () => { paidArm = ""; renderPayouts(); });
function renderPayouts() {
  const M = payMonth();
  const rows = S.customers.filter(c => !isHouse(c)).map(c => ({ c, o: owedNow(c) })).filter(x => x.o.lines.length || x.o.amount > 0.004 || x.o.needPct).sort((a, b) => b.o.amount - a.o.amount);
  $("#p-total").textContent = rows.length ? `${monthLabel(M, true)} payout: ${money(rows.reduce((s, x) => s + x.o.amount, 0))} to ${rows.length} consignor${rows.length === 1 ? "" : "s"}` : "";
  $("#p-body").innerHTML = rows.length ? rows.map(({ c, o }) => {
    const canMail = !!c.email, open = payOpen.has(c.id), nHeld = o.lines.filter(x => x.held).length;
    return `<tr data-c="${c.id}">
      <td><span class="code">${esc(c.code)}</span> <button class="linkbtn" type="button" data-cust="${c.id}">${esc(c.name)}</button><div><button class="linkbtn" type="button" data-pa="stmt" aria-expanded="${open}">${open ? "Hide statement" : "Statement"}</button></div></td>
      <td class="num" style="font-weight:600">${money(o.amount)}${c.payable ? `<div class="cert">${money(c.payable)} carried over</div>` : ""}${o.deducted ? `<div class="cert">−${money(o.deducted)} reversed sale${o.deductions.length === 1 ? "" : "s"}</div>` : ""}${nHeld ? `<div class="flag">${nHeld} held for next month</div>` : ""}</td>
      <td class="num">${o.count}${o.awaiting ? `<div class="cert">${o.awaiting} awaiting buyer payment</div>` : ""}${o.needPct ? `<div class="flag">${o.needPct} PC sale${o.needPct === 1 ? "" : "s"} need a %</div>` : ""}</td>
      <td style="max-width:240px;overflow-wrap:anywhere">${payLine(c) ? esc(payLine(c)) : '<span class="need">Not set</span>'}</td>
      <td class="num">${c.notifiedAt ? fmtDay(c.notifiedAt.slice(0, 10)) + (c.notifiedAmount != null && Math.abs(c.notifiedAmount - o.amount) > 0.004 ? `<div class="cert">was ${money(c.notifiedAmount)}</div>` : "") : '<span class="muted">Not yet</span>'}</td>
      <td><div class="row" style="gap:6px;flex-wrap:nowrap">${canMail ? `<a class="btn ghost sm" data-pa="mail" href="#">Email</a><button class="btn ghost sm" type="button" data-pa="copy">Copy message</button>` : `<span class="muted" style="font-size:12px">No email on file</span>`}<button class="btn sm" type="button" data-pa="paid">${paidArm === c.id ? `Confirm ${money(o.amount)} paid` : "Mark paid"}</button></div></td>
    </tr>${open ? `<tr class="stmt-row" data-c="${c.id}"><td colspan="6">${statementHtml(o.lines, { staff: true, holdable: true, carried: c.payable || 0, deducted: o.deducted })}</td></tr>` : ""}`;
  }).join("") : `<tr><td colspan="6"><div class="empty">Nobody is owed anything for sales through the end of ${esc(monthLabel(M, true))}.</div></td></tr>`;
  renderPayHistory();
}
// Every payout ever logged, by payout month, with an Excel export for the books.
function payHistRows() {
  return S.customers.flatMap(c => (c.payouts || []).map((p, i) => ({ c, p, i }))).sort((a, b) => (b.p.date || "").localeCompare(a.p.date || ""));
}
function renderPayHistory() {
  const all = payHistRows(), sel = $("#ph-month"), cur = sel.value;
  const months = [...new Set(all.map(r => r.p.month || monthKey(r.p.date)))].sort().reverse();
  sel.innerHTML = `<option value="">All months</option>` + months.map(k => `<option value="${k}">${esc(monthLabel(k, true))}</option>`).join("");
  if (months.includes(cur)) sel.value = cur;
  const rows = all.filter(r => !sel.value || (r.p.month || monthKey(r.p.date)) === sel.value);
  $("#ph-total").textContent = rows.length ? `${money(rows.reduce((t, r) => t + (r.p.amount || 0), 0))} across ${rows.length} payout${rows.length === 1 ? "" : "s"}` : "";
  $("#ph-body").innerHTML = rows.length ? rows.map(({ c, p, i }) => `<tr data-c="${c.id}" data-i="${i}">
      <td class="num">${fmtDay(p.date)}</td><td>${p.month ? esc(monthLabel(p.month, true)) : '<span class="muted">—</span>'}</td>
      <td><span class="code">${esc(c.code)}</span> ${esc(c.name)}</td><td class="num">${p.cards || ""}</td><td class="num" style="font-weight:600">${money(p.amount || 0)}</td>
      <td>${esc(PAYM[p.method] || p.method || "")}${p.payTo ? `<div class="cert">${esc(p.payTo)}</div>` : ""}</td><td class="cert">${esc(p.by || "")}</td>
      <td>${p.lines?.length ? `<button class="linkbtn" type="button" data-ph="lines">Cards</button>` : ""}</td></tr>`).join("") : '<tr><td colspan="8"><div class="empty">No payouts logged yet.</div></td></tr>';
}
$("#ph-month").addEventListener("change", renderPayHistory);
$("#ph-body").addEventListener("click", e => {
  if (e.target.dataset.ph !== "lines") return;
  const tr = e.target.closest("tr"), c = custById(tr.dataset.c), p = c?.payouts?.[+tr.dataset.i]; if (!p) return;
  detail.open(`<h2 style="margin:0 0 4px">${esc(c.name)} · ${p.month ? esc(monthLabel(p.month, true)) + " payout" : "Payout"}</h2><p class="muted" style="margin:0 0 12px">Paid ${fmtDay(p.date)} · ${money(p.amount)}${p.method ? ` · ${esc(PAYM[p.method] || p.method)}` : ""}</p>${statementHtml(p.lines, { staff: true, carried: p.carried, deducted: p.deducted })}`);
});
$("#ph-export").addEventListener("click", () => {
  const sel = $("#ph-month").value, rows = payHistRows().filter(r => !sel || (r.p.month || monthKey(r.p.date)) === sel);
  const summary = [["Paid", "Payout month", "Consignor code", "Consignor", "Cards", "Amount", "Method", "Pay to", "Logged by"],
    ...rows.map(({ c, p }) => [p.date, p.month ? monthLabel(p.month, true) : "", c.code, c.name, p.cards || 0, p.amount || 0, PAYM[p.method] || p.method || "", p.payTo || "", p.by || ""])];
  const detailRows = [["Paid", "Payout month", "Consignor code", "Consignor", "Platform", "SKU", "Card", "Cards sold", "Sold", "Sale", "Fee", "Paid to consignor"],
    ...rows.flatMap(({ c, p }) => (p.lines || []).map(x => [p.date, p.month ? monthLabel(p.month, true) : "", c.code, c.name, PLAT[x.plat] || x.plat, x.sku, x.title, x.n || 1, x.from && x.from !== x.sold ? `${x.from.slice(0, 10)} to ${(x.sold || "").slice(0, 10)}` : (x.sold || "").slice(0, 10), x.price || 0, x.fee || 0, x.amt || 0]))];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), "Payouts");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(detailRows), "Cards");
  XLSX.writeFile(wb, `wheelhouse-payouts-${sel || "all"}.xlsx`);
});
$("#p-body").addEventListener("change", e => {
  if (!e.target.classList.contains("pay-incl")) return;
  e.target.checked ? payHold.delete(e.target.dataset.key) : payHold.add(e.target.dataset.key);
  paidArm = ""; renderPayouts();
});
$("#p-body").addEventListener("click", async e => {
  const t = e.target.closest("[data-pa]"); if (!t) return;
  const c = custById(t.closest("tr").dataset.c); if (!c) return;
  const o = owedNow(c), msg = $("#p-msg");
  if (t.dataset.pa === "stmt") { payOpen.has(c.id) ? payOpen.delete(c.id) : payOpen.add(c.id); renderPayouts(); return; }
  if (t.dataset.pa === "mail" || t.dataset.pa === "copy") {
    e.preventDefault();
    const m = payoutEmail(c, o);
    if (t.dataset.pa === "mail") return openMail(c, o, m);
    else {
      try { await navigator.clipboard.writeText(`To: ${c.email}\nSubject: ${m.subject}\n\n${m.body}`); msg.textContent = `Copied the message for ${c.name}. Paste it into an email to ${c.email}.`; }
      catch (err) { msg.textContent = "Your browser blocked copying. Use the Email button instead."; return; }
    }
    await guarded(msg, () => updateDoc(doc(db, "customers", c.id), { notifiedAt: now(), notifiedAmount: Math.round(o.amount * 100) / 100 }));
    return;
  }
  if (t.dataset.pa === "paid") {
    if (paidArm !== c.id) { paidArm = c.id; renderPayouts(); return; }
    paidArm = "";
    await guarded(msg, async () => {
      const r2 = n => Math.round(n * 100) / 100, M = o.month;
      const entry = { date: today(), month: M, amount: r2(o.amount), cards: o.count, method: c.payMethod || "", payTo: c.payMethod === "check" ? (c.mailing || "") : (c.payTo || ""), by: me,
        lines: o.lines.filter(x => !x.held).map(x => ({ kind: x.kind, plat: x.plat, sku: x.sku || "", title: x.title || "", sold: (x.sold || "").slice(0, 10), from: (x.from || "").slice(0, 10), price: r2(x.price || 0), fee: x.fee || 0, amt: r2(x.amt || 0), n: x.n || 1 })),
        ...(c.payable ? { carried: r2(c.payable) } : {}) };
      const ops = o.cards.map(l => upd(l.id, { status: "paid", paidOut: today(), payoutMonth: M }));
      const lots = new Map(), payIds = new Set(o.dropItems.map(x => x.lot.id + "|" + x.pcsId));
      o.dropItems.forEach(x => lots.set(x.lot.id, x.lot));
      (o.deductions || []).forEach(x => lots.set(x.lot.id, x.lot));
      lots.forEach(l => ops.push(upd(l.id, dropPatch((l.items || []).map(x => payIds.has(l.id + "|" + x.pcsId) ? { ...x, status: "paid", paidOut: today(), payoutMonth: M } : x.reversal?.deduct && !x.reversal.applied ? { ...x, reversal: { ...x.reversal, applied: today() } } : x)))));
      if (o.deducted) entry.deducted = Math.round(o.deducted * 100) / 100;
      ops.push(["update", doc(db, "customers", c.id), { payable: 0, payouts: [...(c.payouts || []), entry], notifiedAt: "", notifiedAmount: null }]);
      await commit(ops);
      payOpen.delete(c.id); o.lines.forEach(x => payHold.delete(x.key));
      msg.textContent = `Logged ${c.name}’s ${monthLabel(M, true)} payout of ${money(entry.amount)}. Those cards now show “Paid in ${monthLabel(M)} payout”.`;
    });
  }
});

/* ---------- ledger row edits ---------- */
let delOne = "";
const lmsg = t => { $("#ledger-msg").textContent = t; };
$("#tbody").addEventListener("change", async e => {
  const tr = e.target.closest("tr"), l = S.all.find(x => x.id === tr?.dataset.id); if (!l) return;
  if (e.target.classList.contains("sel")) { e.target.checked ? ui.sel.add(l.id) : ui.sel.delete(l.id); tr.classList.toggle("on", e.target.checked); delArm = false; renderBulk(); return; }
  const f = e.target.dataset.f;
  await guarded($("#ledger-msg"), async () => {
    if (f === "cust" && e.target.value) { await commit([upd(l.id, { cust: e.target.value, custEmail: emailOf(e.target.value) })]); lmsg(`SKU ${l.sku} assigned to ${custById(e.target.value).name}.`); }
    if (f === "url") {
      const url = e.target.value.trim(); if (!url) return;
      const d = detect(url);
      if (!d) { lmsg("That link isn’t from Fanatics Collect or eBay."); return; }
      await updateDoc(listingRef(l.id), { url, item: d.item, plat: d.plat, ...(l.status === "curating" ? { status: "live" } : {}), updatedAt: serverTimestamp() });
      lmsg(`Linked SKU ${l.sku}. It’s now live on the customer’s page.`);
    }
    if (f === "period") {
      const v = e.target.value.trim().toUpperCase(); e.target.value = v;
      if (v === (l.period || "")) return;
      await updateDoc(listingRef(l.id), { period: v, ends: endsFor(v, l), updatedAt: serverTimestamp() });
      lmsg(v ? `SKU ${l.sku} is in auction ${v}.` + (endsFor(v, l) ? ` Ends ${fmtDay(endsFor(v, l))}.` : "") : `Cleared the auction # on SKU ${l.sku}.`);
    }
    if (f === "format") { const v = e.target.value; await updateDoc(listingRef(l.id), { format: v, updatedAt: serverTimestamp() }); lmsg(`SKU ${l.sku} is now ${v === "bin" ? "Buy It Now" : "Auction"}.`); }
    if (f === "price") { const p = parseFloat(e.target.value); await updateDoc(listingRef(l.id), { price: isNaN(p) ? null : p, updatedAt: serverTimestamp() }); }
    if (f === "status") {
      const s = e.target.value, data = { status: s, updatedAt: serverTimestamp() };
      if ((s === "sold" || s === "paid" || s === "pending") && !l.soldDate) data.soldDate = now();
      e.target.className = `stsel s-${s}`;
      await updateDoc(listingRef(l.id), data);
    }
  });
});
$("#tbody").addEventListener("click", async e => {
  if (!e.target.hasAttribute("data-del")) return;
  const id = e.target.closest("tr").dataset.id, l = S.listings.find(x => x.id === id);
  if (delOne !== id) { delOne = id; e.target.textContent = "Sure?"; return; }
  delOne = "";
  await guarded($("#ledger-msg"), async () => { await commit([softRemove(l)]); lmsg(`Removed SKU ${l.sku}. It’s in the Removed tab if you need it back.`); });
});

/* ---------- bulk edit ---------- */
let delArm = false;
function renderBulk() {
  for (const id of ui.sel) if (!S.all.some(l => l.id === id)) ui.sel.delete(id);
  const n = ui.sel.size; $("#bulkbar").hidden = !n;
  if (n) {
    $("#bb-n").textContent = `${n} selected`;
    // No default consignor: Assign does nothing until someone is picked, so a stray click can't move cards to whoever is first alphabetically.
    $("#bb-cust").innerHTML = S.customers.length ? '<option value="">Move to consignor…</option>' + custOptions($("#bb-cust").value) : '<option value="">Add a consignor first</option>';
    $("#bb-batch").innerHTML = S.batches.length ? batchOptions($("#bb-batch").value, "") + '<option value="__out">Take out of batch</option>' : '<option value="">No batches yet</option>';
    if (!delArm) $("#bb-del").textContent = "Remove";
    if (!purgeArm) $("#bb-purge").textContent = "Delete for good";
  }
  const need = S.listings.filter(l => !custById(l.cust)).length;
  $("#needs").hidden = !need;
  $("#needs").innerHTML = need ? `<span><span class="need">${need} card${need === 1 ? " needs" : "s need"} a consignor</span> <span class="muted" style="font-size:12px">Customers can’t see these until they’re assigned.</span></span><button class="btn sm" type="button" id="needs-go">Show and select them</button>` : "";
  const vis = ui.visible, k = vis.filter(id => ui.sel.has(id)).length, all = $("#selAll");
  all.checked = vis.length > 0 && k === vis.length; all.indeterminate = k > 0 && k < vis.length;
}
const selected = () => S.all.filter(l => ui.sel.has(l.id));
async function bulk(btn, fn) {
  btn.disabled = true;
  await guarded($("#ledger-msg"), fn);
  btn.disabled = false; delArm = false; renderLedger();
}
$("#selAll").addEventListener("change", e => { ui.visible.forEach(id => e.target.checked ? ui.sel.add(id) : ui.sel.delete(id)); delArm = false; renderLedger(); });
$("#needs").addEventListener("click", e => {
  if (e.target.id !== "needs-go") return;
  ["#f-q", "#f-plat", "#f-st", "#f-batch"].forEach(s => { $(s).value = ""; }); $("#f-cust").value = "__none";
  ui.sel = new Set(S.listings.filter(l => !custById(l.cust)).map(l => l.id)); renderLedger();
});
$("#bb-cust-go").addEventListener("click", e => bulk(e.target, async () => {
  const c = custById($("#bb-cust").value); if (!c) { lmsg("Pick the consignor to move these cards to first."); $("#bb-cust").focus(); return; }
  const ls = selected();
  await commit(ls.map(l => upd(l.id, { cust: c.id, custEmail: c.email })));
  ui.sel.clear(); $("#bb-cust").value = ""; lmsg(`Assigned ${plural(ls.length)} to ${c.name}. They now show on ${c.name.split(" ")[0]}’s page.`);
}));
$("#bb-st-go").addEventListener("click", e => bulk(e.target, async () => {
  const s = $("#bb-st").value, ls = selected();
  await commit(ls.map(l => upd(l.id, (s === "sold" || s === "paid") && !l.soldDate ? { status: s, soldDate: now() } : { status: s })));
  lmsg(`Set ${plural(ls.length)} to ${STAT[s]}.`);
}));
$("#bb-auc-go").addEventListener("click", e => bulk(e.target, async () => {
  const v = $("#bb-auc").value.trim().toUpperCase(), all = selected(), ls = all.filter(l => l.plat !== "pcs" && l.plat !== "store"), skip = all.length - ls.length;
  if (!ls.length) { lmsg("PC Sportscards and in-store cards don’t have auction numbers."); return; }
  await commit(ls.map(l => upd(l.id, { period: v, ends: endsFor(v, l) })));
  lmsg((v ? `Set auction ${v} on ${plural(ls.length)}.` : `Cleared the auction # on ${plural(ls.length)}.`) + (skip ? ` Skipped ${plural(skip)} from PC Sportscards / in store (no auction numbers).` : ""));
}));
$("#bb-fmt-go").addEventListener("click", e => bulk(e.target, async () => {
  const f = $("#bb-fmt").value, ls = selected();
  await commit(ls.map(l => upd(l.id, { format: f })));
  lmsg(`Set ${plural(ls.length)} to ${f === "bin" ? "Buy It Now" : "Auction"}.`);
}));
$("#bb-batch-go").addEventListener("click", e => bulk(e.target, async () => {
  const v = $("#bb-batch").value, ls = selected(); if (!v) return;
  if (v === "__out") { await commit(ls.map(l => upd(l.id, { batch: "" }))); lmsg(`Took ${plural(ls.length)} out of their batch.`); return; }
  const b = batchById(v); let got = 0;
  await commit(ls.map(l => { if (!custById(l.cust)) { got++; return upd(l.id, { batch: b.id, cust: b.cust, custEmail: emailOf(b.cust) }); } return upd(l.id, { batch: b.id }); }));
  lmsg(`Added ${plural(ls.length)} to batch ${b.id}.` + (got ? ` ${got} had no consignor and now belong to ${custById(b.cust)?.name}.` : ""));
}));
$("#bb-del").addEventListener("click", e => {
  const n = ui.sel.size;
  if (!delArm) { delArm = true; e.target.textContent = `Click again to remove ${plural(n)}`; return; }
  bulk(e.target, async () => {
    const ls = selected();
    await commit(ls.map(softRemove));
    ui.sel.clear(); lmsg(`Removed ${plural(ls.length)}. They’re in the Removed tab, where you can restore them.`);
  });
});
const softRemove = l => upd(l.id, { status: "removed", prevStatus: l.status === "removed" ? (l.prevStatus || "live") : l.status, removedAt: now(), removedBy: me });
const restoreOp = l => upd(l.id, { status: l.prevStatus || "live", prevStatus: null, removedAt: null });
// Archive: hide old paid-out cards everywhere (card list, customer pages). Unarchive puts them back as they were.
const archivePatch = l => upd(l.id, { status: "archived", prevStatus: l.status, archivedAt: now(), archivedBy: me });
$("#bb-arch").addEventListener("click", e => bulk(e.target, async () => {
  const ls = selected().filter(l => l.status === "paid");
  for (let i = 0; i < ls.length; i += 400) await commit(ls.slice(i, i + 400).map(archivePatch));
  ui.sel.clear(); lmsg(`Archived ${plural(ls.length)}. Find them in the Archived tab.`);
}));
$("#bb-unarch").addEventListener("click", e => bulk(e.target, async () => {
  const ls = selected().filter(l => l.status === "archived");
  for (let i = 0; i < ls.length; i += 400) await commit(ls.slice(i, i + 400).map(l => upd(l.id, { status: l.prevStatus || "paid", archivedAt: null, archivedBy: null })));
  ui.sel.clear(); lmsg(`Unarchived ${plural(ls.length)}.`);
}));
let arArm = "";
$("#ar-date").value = (() => { const d = new Date(); d.setDate(0); return d.toISOString().slice(0, 10); })();
$("#ar-date").addEventListener("input", () => { arArm = ""; $("#ar-go").textContent = "Archive"; $("#ar-msg").textContent = ""; });
$("#ar-go").addEventListener("click", async e => {
  await loadHistory();
  const d = $("#ar-date").value; if (!d) { $("#ar-msg").textContent = "Pick a date first."; return; }
  const ls = S.all.filter(l => l.status === "paid" && !isDropoff(l) && (l.soldDate || "").slice(0, 10) && (l.soldDate || "").slice(0, 10) <= d);
  if (!ls.length) { $("#ar-msg").textContent = `No paid-out cards sold on or before ${fmtDay(d)}.`; return; }
  if (arArm !== d + ls.length) { arArm = d + ls.length; e.target.textContent = `Confirm: archive ${ls.length.toLocaleString()} cards`; $("#ar-msg").textContent = `${ls.length.toLocaleString()} paid-out cards sold on or before ${fmtDay(d)}. Click again to archive them.`; return; }
  arArm = ""; e.target.disabled = true; $("#ar-msg").textContent = "Archiving…";
  try { for (let i = 0; i < ls.length; i += 400) await commit(ls.slice(i, i + 400).map(archivePatch)); $("#ar-msg").textContent = `Archived ${ls.length.toLocaleString()} cards. They’re in the Archived tab of the card list if you ever need them.`; }
  catch (err) { console.error(err); $("#ar-msg").textContent = "Something went wrong partway through. Click Archive again to finish the rest."; }
  finally { e.target.disabled = false; e.target.textContent = "Archive"; }
});
$("#bb-restore").addEventListener("click", e => bulk(e.target, async () => {
  const ls = selected().filter(l => l.status === "removed");
  await commit(ls.map(restoreOp));
  ui.sel.clear(); lmsg(`Restored ${plural(ls.length)}.`);
}));
let purgeArm = false;
$("#bb-purge").addEventListener("click", e => {
  const ls = selected().filter(l => l.status === "removed");
  if (!purgeArm) { purgeArm = true; e.target.textContent = `Click again to delete ${plural(ls.length)} for good`; return; }
  purgeArm = false;
  bulk(e.target, async () => {
    await commit(ls.map(l => ["delete", listingRef(l.id)]));
    for (const id of new Set(ls.map(l => l.photo?.id).filter(Boolean))) await dropPhotoIfUnused(id, ls.map(l => l.id));
    ui.sel.clear(); lmsg(`Deleted ${plural(ls.length)} for good.`);
  });
});
// Export the selected cards so links can be pasted in, then re-uploaded through Fanatics export + links (matched by SKU).
$("#bb-export").addEventListener("click", () => {
  const ls = selected().filter(l => !isDropoff(l)).sort(skuDesc);
  if (!ls.length || !window.XLSX) return lmsg("Select some cards first.");
  const rows = ls.map(l => ({ "Wheelhouse SKU": l.sku, Consignor: custById(l.cust)?.name || "", Code: custById(l.cust)?.code || "", "Auction house": PLAT[l.plat] || "", Card: l.title, Grade: l.grade || "Ungraded", "Cert #": l.cert || "", "Auction #": l.period || "", Link: l.url || "" }));
  const ws = XLSX.utils.json_to_sheet(rows);
  ws["!cols"] = [10, 22, 8, 18, 56, 12, 14, 11, 60].map(wch => ({ wch }));
  ws["!freeze"] = { xSplit: 0, ySplit: 1 };
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Cards");
  const custs = [...new Set(ls.map(l => custById(l.cust)?.code).filter(Boolean))];
  XLSX.writeFile(wb, `${custs.length === 1 ? custs[0] : "wheelhouse"}-cards-for-links-${today()}.xlsx`);
  lmsg(`Downloaded ${plural(ls.length)}. Paste each listing link in the Link column, then upload it under Import → Fanatics export + links.`);
});
$("#bb-clear").addEventListener("click", () => { ui.sel.clear(); delArm = false; renderLedger(); });

/* ---------- batches ---------- */
let editingBatch = "", pending = [], bDelArm = "";
function renderBatches() {
  const pc = $("#b-cust").value;
  $("#b-cust").innerHTML = '<option value="">Choose…</option>' + custOptions(pc);
  const bc = $("#bf-cust").value; $("#bf-cust").innerHTML = custOptions(bc, true); syncBfCust();
  if (!$("#b-recv").value && !editingBatch) $("#b-recv").value = today();
  const sort = $("#bf-sort").value, nm = b => custById(b.cust)?.name || "~";
  const byBatch = new Map();
  for (const l of S.listings) if (l.batch) (byBatch.get(l.batch) || byBatch.set(l.batch, []).get(l.batch)).push(l);
  const cardsIn = id => byBatch.get(id) || [];
  const list = S.batches.filter(b => !bc || b.cust === bc).sort(
    sort === "cust" ? (a, b) => nm(a).localeCompare(nm(b)) || (b.recv || "").localeCompare(a.recv || "") :
    sort === "ship" ? (a, b) => (b.ship || "9999").localeCompare(a.ship || "9999") : (a, b) => (b.recv || "").localeCompare(a.recv || ""));
  $("#b-count").textContent = `${S.batches.length} batch${S.batches.length === 1 ? "" : "es"}`;
  if ($("#b-fold-n")) $("#b-fold-n").textContent = `(${S.batches.length})`;
  let last = null, html = "";
  list.forEach(b => {
    const c = custById(b.cust), cards = cardsIn(b.id), sold = cards.filter(isSold).length, notes = S.notes[b.id];
    if (sort === "cust" && b.cust !== last) {
      last = b.cust; const mineB = list.filter(x => x.cust === b.cust);
      html += `<tr class="grp"><td colspan="8">${c ? `<span class="code">${esc(c.code)}</span> ${esc(c.name)}` : b.cust ? "No customer" : "Several customers (PC shipments)"} <span class="muted" style="font-weight:400">· ${mineB.length} batch${mineB.length === 1 ? "" : "es"} · ${mineB.reduce((s, x) => s + (x.cards || cardsIn(x.id).length), 0)} cards</span></td></tr>`;
    }
    html += `<tr data-b="${esc(b.id)}">
      <td><span class="code">${esc(b.id)}</span>${notes ? `<div class="cert" style="white-space:normal;max-width:180px">${esc(notes)}</div>` : ""}</td>
      <td>${c ? `<button class="linkbtn" type="button" data-cust="${c.id}">${esc(c.name)}</button>` : b.cust ? "—" : "Several customers"}</td>
      <td><span class="chip ${b.plat}">${b.plat === "fan" ? "Fanatics" : "PC Sportscards"}</span></td>
      <td class="num">${fmtDay(b.recv)}</td>
      <td class="num">${b.ship ? fmtDay(b.ship) : '<span class="need">Not shipped</span>'}</td>
      <td class="num">${cards.some(isDropoff) ? (() => { const its = cards.filter(isDropoff).flatMap(d => d.items || []); return `${b.cards || its.length} sent<div class="cert">${cards.filter(isDropoff).length} drop-offs · ${its.length} itemized · ${its.filter(x => x.status === "sold" || x.status === "paid").length} sold</div>`; })() : `${b.cards || cards.length} sent<div class="cert">${cards.length} listed · ${sold} sold</div>`}</td>
      <td>${thumbsHtml(b, 3)}</td>
      <td><div class="row" style="gap:6px;flex-wrap:nowrap"><button class="btn ghost sm" type="button" data-ba="cards">Show cards</button>${c?.email ? `<button class="btn ghost sm" type="button" data-ba="receipt" title="${b.receiptAt ? `Receipt sent ${esc(fmtDay(String(b.receiptAt).slice(0, 10)))}` : "No receipt sent yet"}">${b.receiptAt ? "Resend receipt" : "Email receipt"}</button>` : ""}<button class="btn ghost sm" type="button" data-ba="edit">Edit</button><button class="btn ghost sm" type="button" data-ba="del">${bDelArm === b.id ? "Click again to remove" : "Remove"}</button></div></td>
    </tr>`;
    // PC shipments: one line per customer drop-off SKU inside the batch.
    const drops = cards.filter(isDropoff).sort((a, b) => (custById(a.cust)?.name || "").localeCompare(custById(b.cust)?.name || "") || (a.dropDate || "").localeCompare(b.dropDate || ""));
    drops.forEach(d => {
      const dc = custById(d.cust), sm = dropoffSummary(d.items);
      html += `<tr class="sub"><td></td><td colspan="7"><div class="row" style="gap:10px"><button class="linkbtn code" type="button" data-open="${d.id}">SKU ${esc(d.sku)}</button><span>${dc ? `<button class="linkbtn" type="button" data-cust="${dc.id}">${esc(dc.name)}</button>` : "No customer"}</span><span class="muted">dropped off ${d.dropDate ? fmtDay(d.dropDate) : "?"} · ${(d.items || []).length}${d.expected ? ` of ${d.expected}` : ""} cards · ${sm.sold + sm.paid} sold · ${(d.photos || []).length} photo${(d.photos || []).length === 1 ? "" : "s"}</span>${(d.photos || []).length ? `<span class="thumbs">${d.photos.slice(0, 3).map((p, i) => `<button class="thumb" type="button" data-ph="L:${d.id}" data-i="${i}" aria-label="Photo ${i + 1}" style="width:32px;height:32px"><img src="${p.thumb}" alt=""></button>`).join("")}</span>` : ""}</div></td></tr>`;
    });
  });
  $("#b-body").innerHTML = html || '<tr><td colspan="8"><div class="empty">No batches yet. Log one above when a customer drops off cards.</div></td></tr>';
}
function renderPending() {
  $("#b-pending").innerHTML = pending.map((p, i) => `<span class="thumb"><img src="${p.thumb}" alt="Photo ${i + 1}"><button class="rm" type="button" data-rm="${i}" aria-label="Remove photo ${i + 1}">×</button></span>`).join("");
}
function resetBatchForm() {
  editingBatch = ""; pending = []; ["#b-cards", "#b-ship", "#b-notes"].forEach(s => { $(s).value = ""; }); $("#b-recv").value = today();
  $("#b-save").textContent = "Log batch"; $("#b-cancel").hidden = true; renderPending();
}
async function fullPhoto(file) {
  for (const [px, qy] of [[1600, .8], [1200, .72], [900, .65]]) {
    const d = await shrink(file, px, qy);
    if (!d) return null;
    if (d.length < 900000) return d;
  }
  return null;
}
$("#b-photos").addEventListener("change", async e => {
  const files = [...e.target.files]; if (!files.length) return;
  if (pending.length + files.length > 40) { e.target.value = ""; $("#b-msg").textContent = `A batch can hold up to 40 photos. This batch has ${pending.length}, so add ${Math.max(0, 40 - pending.length)} or fewer.`; return; }
  $("#b-msg").textContent = `Preparing ${files.length} photo${files.length === 1 ? "" : "s"}…`;
  let bad = 0;
  for (const f of files) {
    const full = await fullPhoto(f), thumb = full && await shrink(f, 220, .7);
    if (full && thumb) pending.push({ thumb, full }); else bad++;
  }
  e.target.value = ""; $("#b-msg").textContent = bad ? `${bad} file${bad === 1 ? " wasn’t an image" : "s weren’t images"} and got skipped.` : ""; renderPending();
});
$("#b-pending").addEventListener("click", e => { const i = e.target.dataset.rm; if (i != null) { pending.splice(+i, 1); renderPending(); } });
$("#bForm").addEventListener("submit", async e => {
  e.preventDefault();
  const say = t => { $("#b-msg").textContent = t; };
  const cv = $("#b-cust").value, multi = cv === "__multi", cust = multi ? "" : cv;
  if (!custById(cust)) return say("Choose the customer this batch belongs to. Each batch is for one customer.");
  const recv = $("#b-recv").value, ship = $("#b-ship").value;
  if (!recv) return say("Enter the date you received the cards.");
  if (ship && ship < recv) return say("The ship date is before the date received. Check the dates.");
  $("#b-save").disabled = true;
  await guarded($("#b-msg"), async () => {
    const old = editingBatch ? batchById(editingBatch) : null;
    const id = old ? old.id : "B-" + String(await reserve("batch", 1, maxBatchNo())).padStart(4, "0");
    const email = emailOf(cust);
    const fresh = pending.filter(p => !p.id);
    let k = 0;
    for (const p of fresh) {
      say(`Uploading photo ${++k} of ${fresh.length}…`);
      const ref = doc(col("photos"));
      await setDoc(ref, { batch: id, cust, custEmail: email, data: p.full, createdAt: serverTimestamp() });
      p.id = ref.id; delete p.full;
    }
    const keep = new Set(pending.map(p => p.id));
    const ops = [];
    (old?.photos || []).filter(p => !keep.has(p.id)).forEach(p => ops.push(["delete", doc(db, "photos", p.id)]));
    if (old && old.cust !== cust) {
      const ph = await getDocs(query(col("photos"), where("batch", "==", id)));
      ph.docs.filter(d => keep.has(d.id)).forEach(d => ops.push(["update", d.ref, { cust, custEmail: email }]));
    }
    ops.push(["set", doc(db, "batches", id), {
      cust, custEmail: email, plat: $("#b-plat").value, cards: parseInt($("#b-cards").value, 10) || 0, recv, ship,
      photos: pending.map(p => ({ id: p.id, thumb: p.thumb })), updatedAt: serverTimestamp(), ...(old ? {} : { createdAt: serverTimestamp(), createdBy: me })
    }]);
    ops.push(["set", doc(db, "batchNotes", id), { notes: $("#b-notes").value.trim() }]);
    await commit(ops);
    // A PC Sportscards batch is the customer's drop-off: keep one drop-off SKU in step with it.
    const plat = $("#b-plat").value, cards = parseInt($("#b-cards").value, 10) || 0;
    const bphotos = pending.map(p => ({ id: p.id, thumb: p.thumb, fromBatch: true }));
    let drop = S.all.find(l => isDropoff(l) && l.batch === id && l.status !== "removed");
    // A drop-off already made from the sorting list for this customer and day (with no batch yet) becomes this batch's SKU.
    let linked = false;
    if (plat === "pcs" && !drop) {
      drop = S.all.find(l => isDropoff(l) && l.cust === cust && !l.batch && l.dropDate === recv && l.status !== "removed");
      if (drop) { linked = true; await updateDoc(listingRef(drop.id), { batch: id, ...(cards ? {} : { expected: drop.expected || 0 }), updatedAt: serverTimestamp() }); }
    }
    if (plat === "pcs") {
      if (!drop) drop = await newDropoff({ cust, dropDate: recv, batch: id, expected: cards, photos: bphotos });
      else await updateDoc(listingRef(drop.id), { cust, custEmail: email, dropDate: recv, expected: cards || drop.expected || 0, batch: id, title: `PC Sportscards drop-off · ${fmtDay(recv)}`,
        photos: [...bphotos, ...(drop.photos || []).filter(p => !p.fromBatch && !bphotos.some(q => q.id === p.id))], updatedAt: serverTimestamp() });
    }
    say(`${old ? "Saved" : "Logged"} batch ${id}.` + (plat === "pcs" && !old ? (linked ? ` Linked it to drop-off SKU ${drop.sku}.` : ` Drop-off SKU ${drop.sku} is ready for its cards.`) : ""));
    const receipt = !old ? { b: { id, cust, plat, cards, recv, photos: pending.map(p => ({ id: p.id, thumb: p.thumb })) } } : null;
    resetBatchForm();
    if (receipt && custById(cust)?.email) openReceipt(receipt.b);
  });
  $("#b-save").disabled = false;
});
$("#b-cancel").addEventListener("click", () => { resetBatchForm(); $("#b-msg").textContent = ""; });
$("#bf-cust").addEventListener("change", renderBatches);
syncBfCust = searchable("#bf-cust", "All customers · type to search");
$("#bf-sort").addEventListener("change", renderBatches);
$("#b-body").addEventListener("click", async e => {
  const a = e.target.dataset.ba; if (!a) return;
  const id = e.target.closest("tr").dataset.b, b = batchById(id); if (!b) return;
  if (a === "receipt") { e.target.disabled = true; try { await openReceipt(b); } finally { e.target.disabled = false; } return; }
  if (a === "cards") {
    ["#f-q", "#f-plat", "#f-st"].forEach(s => { $(s).value = ""; }); $("#f-cust").value = ""; $("#f-batch").value = id; bDelArm = ""; renderLedger();
    reveal($("#ledger"), { block: "start" });
  }
  if (a === "edit") {
    editingBatch = id; bDelArm = ""; $("#b-cust").value = b.cust || ""; $("#b-plat").value = b.plat; $("#b-cards").value = b.cards || "";
    $("#b-recv").value = b.recv || ""; $("#b-ship").value = b.ship || ""; $("#b-notes").value = S.notes[id] || ""; pending = (b.photos || []).map(p => ({ ...p }));
    $("#b-save").textContent = `Save ${id}`; $("#b-cancel").hidden = false; $("#b-msg").textContent = ""; renderPending();
    reveal($("#batches"), { block: "start" });
  }
  if (a === "del") {
    if (bDelArm !== id) { bDelArm = id; renderBatches(); return; }
    bDelArm = "";
    await guarded($("#b-msg"), async () => {
      const ops = [["delete", doc(db, "batches", id)], ["delete", doc(db, "batchNotes", id)]];
      (b.photos || []).forEach(p => ops.push(["delete", doc(db, "photos", p.id)]));
      (await getDocs(query(col("listings"), where("batch", "==", id)))).docs.forEach(d => ops.push(upd(d.id, { batch: "" })));
      await commit(ops);
      $("#b-msg").textContent = `Removed batch ${id}. Its cards are still listed.`;
    });
  }
});

/* ---------- staff access ---------- */
function renderStaffList() {
  $("#staffList").innerHTML = [...S.staff].sort((a, b) => a.id.localeCompare(b.id)).map(s => `<div class="staff-row"><span>${esc(s.id)}${s.id === me ? ' <span class="muted">(you)</span>' : ""}</span>${s.id === me ? "" : `<button class="btn ghost sm" type="button" data-unstaff="${esc(s.id)}">${staffArm === s.id ? "Click again to remove" : "Remove"}</button>`}</div>`).join("");
}
let staffArm = "";
$("#staffForm").addEventListener("submit", async e => {
  e.preventDefault();
  const email = $("#s-email").value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $("#s-msg").textContent = "Enter a valid email."; return; }
  await guarded($("#s-msg"), async () => {
    await setDoc(doc(db, "staff", email), { addedBy: me, addedAt: serverTimestamp() });
    $("#s-email").value = ""; $("#s-msg").textContent = `${email} can now sign in at the staff page.`;
  });
});
$("#staffList").addEventListener("click", async e => {
  const em = e.target.dataset.unstaff; if (!em) return;
  if (staffArm !== em) { staffArm = em; renderStaffList(); return; }
  staffArm = "";
  await guarded($("#s-msg"), async () => { await deleteDoc(doc(db, "staff", em)); $("#s-msg").textContent = `Removed ${em}.`; });
});

/* ---------- spreadsheet import ---------- */
const FIELDS = [
  { k: "cust", label: "Consignor (code, email or name)", re: /consign|customer|owner|client|^code$|e-?mail/i, only: "full" },
  { k: "url", label: "Listing link", re: /url|link/i },
  { k: "item", label: "eBay item #", re: /item.?(id|#|no|num)|ebay.?(id|item|#|no)|listing.?(id|#|no)/i },
  { k: "title", label: "Card", re: /title|card|desc|player|name/i },
  { k: "grade", label: "Grade", re: /grade/i },
  { k: "cert", label: "Cert #", re: /cert|serial/i },
  { k: "price", label: "Price / current bid", re: /price|bid|amount|sold.?for|current|value/i },
  { k: "period", label: "Auction #", re: /auction ?(#|no|num)|^auction$/i },
  { k: "format", label: "Format", re: /format|listing.?type|^type$/i, only: "full" },
  { k: "status", label: "Status", re: /status|state/i },
  { k: "sku", label: "SKU", re: /sku/i },
  { k: "plat", label: "Auction house", re: /platform|site|market|auction ?house/i, only: "full" },
  { k: "batch", label: "Batch", re: /batch/i, only: "full" },
  { k: "split", label: "Split % (override)", re: /split/i, only: "full" },
];
let imp = null, importing = false;
const itype = () => document.querySelector('input[name="itype"]:checked').value;
function cellStr(v) {
  if (Object.prototype.toString.call(v) === "[object Date]") return isNaN(v) ? "" : v.toISOString();
  if (typeof v === "number") return Number.isInteger(v) ? v.toFixed(0) : String(v);
  return String(v ?? "").trim();
}
// Columns for a consignor list. Order matters: the first rule that matches a header claims it.
const CFIELDS = [
  { k: "code", label: "Consignor code", re: /^number$|^code$|consignor ?(code|#|id|number)|account ?(#|no|number)|cust.?id/i },
  { k: "since", label: "Consignor since", re: /^created$|created on|date added|^since/i },
  { k: "byName", label: "Created by", re: /created by|added by/i },
  { k: "email", label: "Email (their login)", re: /e-?mail/i },
  { k: "phone", label: "Phone", re: /phone|cell|mobile|tel/i },
  { k: "first", label: "First name", re: /first/i },
  { k: "last", label: "Last name", re: /^last ?name$|surname|^last$/i },
  { k: "name", label: "Full name", re: /^(full ?)?name$|^(consignor|customer|client)( name)?$/i },
  { k: "company", label: "Company (used if no name)", re: /company|business/i },
  { k: "balance", label: "Balance", re: /^balance/i },
  { k: "payable", label: "Payable (owed now)", re: /payable|owed/i },
  { k: "rate", label: "Split / payout %", re: /^payout$|payout ?%|split|^rate$|percent/i },
  { k: "invType", label: "Inventory type", re: /inventory type/i },
  { k: "pay1", label: "Payout info (Address line 1)", re: /address line 1|address 1|^address$|street|payout (info|details)/i },
  { k: "pay2", label: "Payment method", re: /payment method|pay(out)? method|venmo|paypal/i },
  { k: "addr2", label: "Address line 2", re: /address line 2|address 2/i },
  { k: "city", label: "City", re: /^city$/i },
  { k: "state", label: "State", re: /^state$/i },
  { k: "zip", label: "Zip", re: /zip|postal/i },
  { k: "notify", label: "Notifications", re: /notif|opt.?in|subscribe/i },
];
// Payout info in old exports is free text spread over Address Line 1 and Payment Method:
// "Venmo: @handle", "PayPal: x@y.com", "Check/Bill Pay", or a street address for checks.
function parsePayout(p1, p2, a2, city, state, zip) {
  const clean = s => String(s || "").trim();
  const isAddr = s => /^\d+\s+[A-Za-z]/.test(s) && !/@/.test(s);
  const street = [p1, a2].map(clean).filter(isAddr);
  const pay = [p2, p1, a2].map(clean).filter(s => s && !isAddr(s));
  const tail = [clean(city), [clean(state), clean(zip)].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const mailing = street.length || clean(city) ? [...street, tail].filter(Boolean).join(", ") : "";
  let payMethod = "", payTo = "";
  const notes = [];
  for (const s of pay) {
    let m, d = "";
    if (/venmo/i.test(s) || /^@/.test(s)) { m = "venmo"; d = s.replace(/venmo/i, "").replace(/^[\s:@]+/, "").replace(/\s+/g, ""); d = d ? "@" + d : ""; }
    else if (/paypal/i.test(s)) { m = "paypal"; d = (s.match(/[^\s@:]+@[^\s@]+\.[A-Za-z]{2,}/) || [""])[0].toLowerCase(); }
    else if (/check|bill ?pay/i.test(s)) m = "check";
    else { m = "other"; d = s; }
    if (!payMethod) { payMethod = m; payTo = d; } else notes.push(s);
  }
  if (!payMethod && mailing) payMethod = "check";
  return { payMethod, payTo, mailing, payNote: notes.join("; ") };
}
const money2 = v => { const n = parseFloat(String(v || "").replace(/[^0-9.-]/g, "")); return isNaN(n) ? 0 : Math.round(n * 100) / 100; };
// Fanatics collection export: only these columns are used, everything else in the file is ignored.
const FFIELDS = [
  { k: "sku", label: "Wheelhouse SKU (from Export for links)", re: /wheelhouse sku/i },
  { k: "url", label: "Listing link (the column you add)", re: /url|link/i },
  { k: "cert", label: "Cert #", re: /cert/i },
  { k: "title", label: "Card", re: /title|card|desc/i },
  { k: "grade", label: "Grade", re: /grade/i },
  { k: "period", label: "Auction # (from Grab Fanatics links)", re: /^auction ?#|^auction$|auction no/i },
  { k: "ends", label: "Auction ends", re: /^ends|end date|auction ends/i },
  { k: "price", label: "Price (Buy It Now price, or the hammer price once sold)", re: /^(asking |buy it now |bin |hammer |sold |sale )?price$/i },
  { k: "fstatus", label: "Status (Sold / Unsold / Live)", re: /^status$/i },
  { k: "fsold", label: "Sold date", re: /^sold( date)?$|^date sold$/i },
];
// Item export from the old consignment system (one row per card ever consigned).
const HFIELDS = [
  { k: "sku", label: "SKU", re: /^sku$/i },
  { k: "account", label: "Account (consignor code)", re: /^account$/i },
  { k: "invType", label: "Inventory type", re: /^inventory type$/i },
  { k: "status", label: "Status", re: /^status$/i },
  { k: "brand", label: "Brand (year & set)", re: /^brand$/i },
  { k: "desc", label: "Description (player)", re: /^description$/i },
  { k: "details", label: "Details (parallel)", re: /^details$/i },
  { k: "cardno", label: "Card number", re: /^card number$/i },
  { k: "color", label: "Color (older card numbers)", re: /^colou?r$/i },
  { k: "size", label: "Size (older grades & lots)", re: /^size$/i },
  { k: "grade", label: "Grade (Cert)", re: /^grade/i },
  { k: "title", label: "Title (fallback)", re: /^title$/i },
  { k: "shelf", label: "Shelf (auction house)", re: /^shelf$/i },
  { k: "paid", label: "Paid (Yes?)", re: /^paid/i },
  { k: "created", label: "Created", re: /^created$/i },
  { k: "soldDate", label: "Last sold", re: /^last sold$/i },
  { k: "salePrice", label: "Sale price", re: /^historic sale price$/i },
  { k: "portion", label: "Consignor portion", re: /^historic consignor portion$/i },
  { k: "tagPrice", label: "Tag price", re: /^tag price$/i },
  { k: "auction", label: "Auction No. / payout month", re: /^auction/i },
];
// PC Sportscards "My Consignments" export. Cards are identified by PC Sportscards' own Card #.
const PFIELDS = [
  { k: "pcsId", label: "PC Sportscards card #", re: /^card ?#$|^card ?(id|no|number)$/i },
  { k: "title", label: "Card", re: /^card$|title|description/i },
  { k: "status", label: "Status", re: /^status$/i },
  { k: "listed", label: "Date listed", re: /listed/i },
  { k: "soldDate", label: "Date sold", re: /date sold/i },
  { k: "paidDate", label: "Date paid", re: /date paid/i },
  { k: "price", label: "Sale price / current bid", re: /sales? price|^price$|current|bid/i },
  { k: "net", label: "Your payout (after fees)", re: /your payout|payout|^net/i },
  { k: "grade", label: "Grade (optional)", re: /^grade/i },
  { k: "cert", label: "Cert # (optional)", re: /cert/i },
  { k: "item", label: "eBay item # (optional)", re: /item.?(#|id|no|num)|ebay.?(#|id|item)/i },
  { k: "url", label: "Link (optional)", re: /url|link/i },
];
const FLISTS = { cust: CFIELDS, fan: FFIELDS, hist: HFIELDS, pcs: PFIELDS };
const fieldsFor = type => FLISTS[type] || FIELDS.filter(f => !f.only || f.only === type);
function guessMap(headers, type) {
  const map = {}, used = new Set();
  (FLISTS[type] || FIELDS).forEach(f => {
    if (f.only && f.only !== type) { map[f.k] = -1; return; }
    const i = headers.findIndex((h, ix) => !used.has(ix) && f.re.test(h));
    map[f.k] = i; if (i >= 0) used.add(i);
  });
  return map;
}
function readFile(file) {
  if (!file) return;
  if (!window.XLSX) { $("#i-msg").textContent = "The spreadsheet reader didn’t load. Check your connection and reload the page."; return; }
  const fr = new FileReader();
  fr.onload = () => {
    try {
      const isText = /\.(csv|tsv|txt)$/i.test(file.name);
      const wb = XLSX.read(new Uint8Array(fr.result), { type: "array", raw: isText, cellDates: true });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const all = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" }).map(r => r.map(cellStr));
      const hi = all.findIndex(r => r.filter(Boolean).length >= 2);
      if (hi < 0) throw new Error("empty");
      const headers = all[hi].map((h, i) => h || `Column ${i + 1}`);
      const rows = all.slice(hi + 1).filter(r => r.some(Boolean));
      imp = { file: file.name, headers, rows, map: guessMap(headers, itype()) };
      if (itype() !== "cust") loadHistory().then(() => renderImport());
      $("#drop-t").innerHTML = `<b>${esc(file.name)}</b> · ${rows.length} rows · choose a different file`;
      $("#i-msg").textContent = "";
    } catch (err) { imp = null; $("#i-msg").textContent = `Couldn’t read ${file.name}. Save it as .csv or .xlsx and try again.`; }
    renderImport();
  };
  fr.readAsArrayBuffer(file);
}
function planImport() {
  const type = itype(), m = imp.map;
  const used = new Set(S.all.map(l => l.sku));
  let next = Math.max(S.topSku || 0, maxSku()) + 1;
  const byItem = new Map(S.all.filter(l => l.item).map(l => [l.item, l]));
  const seen = new Set(), pick = batchById($("#i-batch").value);
  return imp.rows.map(r => {
    const g = k => m[k] >= 0 ? String(r[m[k]] ?? "").trim() : "";
    let url = g("url"), item = g("item").replace(/\D/g, ""); const d = detect(url);
    if (!item && d) item = d.item;
    const pv = g("plat");
    const rowBt = pick || (g("batch") && batchById(g("batch").toUpperCase())) || null;
    const plat = type === "pcs" ? "pcs" : d ? d.plat : pv ? (/ebay/i.test(pv) ? "pcs" : platFromShelf(pv)) : type === "full" ? (rowBt && rowBt.plat) || $("#i-plat").value : "";
    if (!url && item && plat === "pcs") url = "https://www.ebay.com/itm/" + item;
    const title = g("title");
    if (!title && !item && !url) return null;
    const label = title || item || url;
    if (!plat) return { act: "skip", why: type === "full" ? "Choose the auction house above" : "No Fanatics or eBay link", label };
    if (!url && type !== "full") return { act: "skip", why: "No link or eBay item #", label };
    if (!title) return { act: "skip", why: "No card title", label };
    if (item) { if (seen.has(item)) return { act: "skip", why: "Same item # is in the file twice", label }; seen.add(item); }
    const grade = normGrade(g("grade")), cert = g("cert");
    const pr = g("price").replace(/[^0-9.]/g, ""), price = pr ? parseFloat(pr) : null;
    const period = g("period").toUpperCase();
    const sv = g("status").toLowerCase();
    const status = !sv ? "" : /curat/.test(sv) ? "curating" : /unsold|not sold|no sale|return/.test(sv) ? "unsold" : /paid/.test(sv) ? "paid" : /sold/.test(sv) ? "sold" : "live";
    const fv = g("format").toLowerCase();
    // Blank format: Fanatics and PC Sportscards cards are auctions, in-store cards are Buy It Now.
    const format = /bin|buy|fixed/.test(fv) ? "bin" : /auc/.test(fv) ? "auction" : plat === "store" ? "bin" : plat === "fan" || plat === "pcs" || isAuctionNo(period) ? "auction" : "bin";
    const bt = pick || (g("batch") && batchById(g("batch").toUpperCase())) || null;
    let cust = "", warn = "";
    if (type === "full") {
      const cv = g("cust").toLowerCase();
      const c = cv && S.customers.find(x => x.code.toLowerCase() === cv || (x.email || "").toLowerCase() === cv || x.name.toLowerCase() === cv);
      if (c) cust = c.id; else warn = cv ? `Consignor “${g("cust")}” not found` : "No consignor in this row";
    }
    if (!cust && bt) { cust = bt.cust; warn = ""; }
    // A batch belongs to one consignor, so a row can't put someone else's card into it.
    if (bt && cust && bt.cust && bt.cust !== cust) return { act: "skip", why: `Batch ${bt.id} belongs to ${custById(bt.cust)?.name || "another consignor"}`, label };
    const sp = parseFloat(g("split").replace(/[^0-9.]/g, "")), split = isNaN(sp) ? null : sp <= 1 && sp > 0 ? sp * 100 : sp;
    const ex = item && byItem.get(item);
    if (ex && ex.status === "removed") return { act: "skip", why: `Removed earlier (SKU ${ex.sku}). Restore it from the Removed tab to bring it back.`, label };
    if (ex) return { act: "update", label: title, target: ex, price, period, status, cust, batch: bt ? bt.id : "", warn: "" };
    let sku = g("sku").replace(/\D/g, ""), auto = false;
    sku = sku && sku.length <= 6 ? pad6(sku) : "";
    if (!sku || used.has(sku)) { while (used.has(pad6(next))) next++; sku = pad6(next++); auto = true; }
    used.add(sku);
    if (grade !== "Ungraded" && !cert) warn = warn || "Graded, but no cert #";
    return { act: "new", label: title, warn, auto, data: { sku, cust, batch: bt ? bt.id : "", plat, url, item, title, grade, cert, format, price, ends: endsFor(period, { plat }), ...(split != null ? { split } : {}), ...(period ? { period } : {}), status: status || (url ? "live" : "curating"), soldDate: (status === "sold" || status === "paid") ? now() : "" } };
  }).filter(Boolean);
}
function planCust() {
  const m = imp.map;
  const byEmail = new Map(S.customers.filter(c => c.email).map(c => [c.email.toLowerCase(), c]));
  const byName = new Map(S.customers.map(c => [c.name.toLowerCase(), c]));
  const byCode = new Map(S.customers.map(c => [c.code, c]));
  const codes = new Set(S.customers.map(c => c.code));
  const seen = new Set();
  return imp.rows.map(r => {
    const g = k => m[k] >= 0 ? String(r[m[k]] ?? "").trim() : "";
    let name = g("name") || [g("first"), g("last")].filter(Boolean).join(" ");
    if (g("name") && g("last") && !g("name").includes(g("last"))) name = [g("name"), g("last")].join(" ");
    const company = g("company");
    name = (name || company).replace(/\s+/g, " ").trim();
    const email = g("email").toLowerCase();
    if (!name && !email) return null;
    const label = name || email;
    if (!name) return { act: "skip", why: "No name or company", label, email };
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { act: "skip", why: "Email doesn’t look right", label, email };
    if (email && seen.has(email)) return { act: "skip", why: "Same email is in the file twice", label, email };
    if (email) seen.add(email);
    const fileCode = g("code").toUpperCase().replace(/\s+/g, "");
    const ex = (email && byEmail.get(email)) || (fileCode && byCode.get(fileCode) && byCode.get(fileCode).name.toLowerCase() === name.toLowerCase() && byCode.get(fileCode)) || (!email && byName.get(name.toLowerCase()));
    if (ex) return { act: "skip", why: `Already a consignor (${ex.code})`, label, email };
    let rate = parseFloat(g("rate").replace(/[^0-9.]/g, ""));
    if (rate > 0 && rate <= 1) rate = Math.round(rate * 1000) / 10;
    if (isNaN(rate) || rate < 0 || rate > 100) rate = 100;
    const code = fileCode && !codes.has(fileCode) ? fileCode : nextCode(name, codes);
    codes.add(code);
    const pay = parsePayout(g("pay1"), g("pay2"), g("addr2"), g("city"), g("state"), g("zip"));
    const st = g("since"), sinceT = st ? Date.parse(st) : NaN;
    const nv = g("notify");
    const data = {
      code, name, email, phone: fmtPhone(g("phone")), rate, ...pay,
      company: company && company !== name ? company : "",
      since: isNaN(sinceT) ? "" : new Date(sinceT).toISOString().slice(0, 10),
      addedByName: g("byName"), invType: g("invType"),
      balance: money2(g("balance")), payable: money2(g("payable")),
      notify: nv ? !/^(false|no|n|0|off)$/i.test(nv) : true,
    };
    const warns = [];
    if (!email) warns.push("No email, so they can’t sign in until you add one");
    if (!pay.payMethod) warns.push("No payout method");
    else if (pay.payMethod === "paypal" && !pay.payTo) warns.push("PayPal email missing");
    else if (pay.payMethod === "check" && !pay.mailing) warns.push("No mailing address for checks");
    if (fileCode && fileCode !== code) warns.push(`Code ${fileCode} was taken, so this one is ${code}`);
    return { act: "new", label: name, email, warn: warns.join(" · "), data };
  }).filter(Boolean);
}
// Match each row of a Fanatics export to a card already entered: cert number first, then exact title.
function planFan() {
  const m = imp.map, pick = batchById($("#i-batch").value);
  const digits = v => String(v || "").replace(/\D/g, "").replace(/^0+(?=\d)/, ""); // BGS certs come with leading zeros
  const norm = t => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const byCert = new Map();
  S.listings.filter(l => digits(l.cert)).sort((a, b) => (a.plat === "fan" ? 1 : 0) - (b.plat === "fan" ? 1 : 0)).forEach(l => byCert.set(digits(l.cert), l));
  // Loose match on the card's name (for rows that only have a link): every meaningful word of one site card,
  // ignoring grade words, must appear in the Fanatics title, and only one unlinked Fanatics card may qualify.
  const STOP = new Set(["the","rc","rookie","card","base","psa","sgc","bgs","cgc","gem","mint","nm","mt","ex","auth","dna","of"]);
  const words = t => norm(t).split(" ").filter(w => w && !STOP.has(w));
  const fuzzyPool = S.listings.filter(l => l.plat === "fan" && !l.url && !isDropoff(l));
  const fuzzyCard = text => {
    const have = new Set(words(text)); if (have.size < 4) return null;
    const hits = fuzzyPool.filter(l => { const w = words(l.title); return w.length >= 3 && w.filter(x => have.has(x)).length >= Math.max(3, Math.ceil(w.length * 0.85)); });
    return hits.length === 1 ? hits[0] : null;
  };
  const byTitle = new Map();
  S.listings.filter(l => l.plat === "fan" && !l.url).forEach(l => { const k = norm(l.title); byTitle.set(k, byTitle.has(k) ? null : l); });
  // A card that already has this exact listing is found by its link, even when the sheet has nothing else.
  const linkKey = u => { const m = String(u || "").match(/fanaticscollect\.com\/(weekly|premier|fixed|buy-now|marketplace\/item|share\/vault\/[^/]+)\/([0-9a-z-]+)/i); return m ? (m[1] + "/" + m[2]).toLowerCase() : String(u || "").split("?")[0].replace(/\/$/, "").toLowerCase(); };
  const byUrl = new Map(); S.all.filter(l => l.url && l.status !== "removed").forEach(l => byUrl.set(linkKey(l.url), l));
  const used = new Set(), usedSku = new Set(S.all.map(l => l.sku));
  let next = Math.max(S.topSku || 0, maxSku()) + 1;
  return imp.rows.map(r => {
    const g = k => m[k] >= 0 ? String(r[m[k]] ?? "").trim() : "";
    const url = g("url"), title = g("title"), cert = digits(g("cert")), grade = normGrade(g("grade")), skuIn = digits(g("sku"));
    const period = g("period").toUpperCase(), endsRaw = g("ends"), ends = /^\d{4}-\d{2}-\d{2}/.test(endsRaw) ? endsRaw.slice(0, 10) : isoDay(endsRaw).slice(0, 10);
    if (!url && !title && !cert && !skuIn) return null;
    const label = title || `Cert ${cert}`;
    const d = url ? detect(url) : null;
    if (url && !d) return { act: "skip", why: "Link isn’t from Fanatics Collect or eBay", label };
    let t = skuIn && S.listings.find(l => l.sku === skuIn.padStart(6, "0") && !isDropoff(l)), how = "SKU";
    if (!t && url) { t = byUrl.get(linkKey(url)); how = "link"; }
    if (!t) { t = cert && byCert.get(cert); how = "cert"; }
    if (!t) { t = byTitle.get(norm(title)); how = "title"; }
    if (!t && url && !cert) { t = fuzzyCard(title || decodeURIComponent(url.split("?")[0].split("/").pop()).replace(/-/g, " ")); how = "card name"; }
    if (t && used.has(t.id)) return { act: "skip", why: `Same card as another row (SKU ${t.sku})`, label };
    if (t) {
      used.add(t.id);
      if (!url) return { act: "skip", why: `No link yet (matches SKU ${t.sku})`, label };
      const fst = (g("fstatus") || "").toLowerCase(), soldNow = /^sold/.test(fst), unsoldNow = /unsold|not sold|passed/.test(fst);
      const pr = parseFloat(g("price").replace(/[^0-9.]/g, "")), soldD = (g("fsold") || ends || "").slice(0, 10);
      // Sold on Fanatics: the hammer price becomes the sale price (the customer's split comes from it). Already-paid cards are left alone.
      const saleChange = !["paid", "archived", "removed", "returned"].includes(t.status) && ((soldNow && pr > 0 && (t.status !== "sold" || +t.price !== pr)) || (unsoldNow && t.status !== "unsold" && t.status !== "sold"));
      const fresh = (period && period !== (t.period || "")) || (ends && ends !== (t.ends || "")) || (/\/buy-now\//i.test(url) && t.format !== "bin") || saleChange;
      if (t.url === url && !fresh) return { act: "skip", why: `Already linked (SKU ${t.sku})`, label };
      const bin = /\/buy-now\//i.test(url);
      const patch = { url, item: d.item, plat: d.plat, ...(period ? { period } : {}), ...(ends ? { ends } : {}), ...(bin ? { format: "bin", period: t.period && !isAuctionNo(t.period) ? t.period : "BIN", ends: "" } : {}), ...(bin && pr > 0 ? { price: pr } : {}) };
      if (t.status === "curating") { patch.status = "live"; patch.liveAt = now(); }
      if (saleChange && soldNow) Object.assign(patch, { status: "sold", price: pr, soldDate: soldD || today() });
      else if (saleChange && unsoldNow) patch.status = "unsold";
      if (!digits(t.cert) && cert) patch.cert = cert;
      if ((!t.grade || t.grade === "Ungraded") && grade !== "Ungraded") patch.grade = grade;
      if (!custById(t.cust) && pick) { patch.cust = pick.cust; patch.custEmail = emailOf(pick.cust); patch.batch = pick.id; }
      return { act: "update", how, target: t, patch, label: t.title, grade, cert, period, ends };
    }
    const unm = $("#i-unm")?.value || "skip";
    // Wheelhouse's own cards can come in without a link (e.g. the Fanatics collection export): added as being curated.
    if (!url && unm === "house" && (title || cert)) {
      while (usedSku.has(pad6(next))) next++;
      const sku = pad6(next++); usedSku.add(sku);
      return { act: "new", auto: true, label, warn: "Added as Wheelhouse inventory", data: { sku, cust: houseCust()?.id || "__house", batch: "", plat: "fan", url: "", item: "", title, grade, cert, format: "auction", price: null, ends: "", status: "curating", soldDate: "" } };
    }
    if (!url) return { act: "skip", why: "No link, and no matching card entered", label };
    if (unm === "skip") return { act: "skip", why: "Not on the site. Left out (choose above to add it)", label: title || url.split("/").pop().replace(/-/g, " ").slice(0, 80) };
    if (!title && !cert) return { act: "skip", why: "Only a link, with no card name or cert to match it to", label: url.split("/").pop().replace(/-/g, " ").slice(0, 80) };
    const houseId = unm === "house" ? (houseCust()?.id || "__house") : "";
    while (usedSku.has(pad6(next))) next++;
    const sku = pad6(next++); usedSku.add(sku);
    return { act: "new", auto: true, label, warn: houseId ? "Added as Wheelhouse inventory" : pick ? "" : "No matching card. Added for you to assign.", data: { sku, cust: houseId || (pick ? pick.cust : ""), batch: houseId ? "" : pick ? pick.id : "", period, ends, plat: d.plat, url, item: d.item, title, grade, cert, format: d.plat === "pcs" ? "auction" : "bin", price: null, ends: "", status: "live", soldDate: "" } };
  }).filter(Boolean);
}
function pcsStatus(st) {
  st = st.toLowerCase();
  // Unsold first, so "Not Sold" / "Did Not Sell" never reads as a sale. Unsold cards pay $0 to everyone.
  if (/unsold|not sold|did ?n.?t sell|no sale|no bids|ended without|expired/.test(st)) return "unsold";
  if (/received payment|paid/.test(st)) return "received";
  if (/cancel|return/.test(st)) return "cancelled";
  if (/sold/.test(st) && !/unsold/.test(st)) return "awaiting";
  if (/listed|active/.test(st)) return "live";
  if (/unsold|ended|expired/.test(st)) return "unsold";
  return "";
}
const firstOfMonth = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1, 12).toISOString().slice(0, 10); };
// PC Sportscards export → the unsorted list (meta/pcsPool), plus status updates for cards already sorted into drop-off SKUs.
const PRANK = { live: 1, unsold: 1, awaiting: 2, sold: 3, paid: 4 };
// Status moves forward only, except a sale that falls through (cancelled/returned) before the consignor is paid.
const moves = (from, to) => from !== "cancelled" && (to === "cancelled" ? true : (PRANK[to] || 0) > (PRANK[from] || 0) || (from === "live" && to === "unsold"));
const normTitle = t => (t || "").toLowerCase().replace(/\s+/g, " ").trim();
function planPcs() {
  const m = imp.map;
  const recent = parseInt($("#i-recent").value, 10) || 0;
  if (!$("#i-cutoff").value) $("#i-cutoff").value = firstOfMonth();
  const cutoff = $("#i-cutoff").value;
  const g = (r, k) => m[k] >= 0 ? String(r[m[k]] ?? "").trim() : "";
  const rows = imp.rows.map(r => ({ r, listed: isoDay(g(r, "listed")) })).sort((a, b) => b.listed.localeCompare(a.listed));
  const scan = recent ? rows.slice(0, recent) : rows;
  const inDrop = new Map();
  S.all.filter(isDropoff).forEach(l => (l.items || []).forEach((x, i) => { if (x.pcsId) inDrop.set(x.pcsId, { lot: l, i }); }));
  const inPool = new Map((S.pool || []).map(x => [x.pcsId, x]));
  const asCard = new Map(S.all.filter(l => l.pcsId && !isDropoff(l)).map(l => [l.pcsId, l]));
  const seen = new Set();
  const plan = scan.map(({ r, listed }) => {
    const pcsId = g(r, "pcsId").replace(/\.0+$/, ""), title = g(r, "title");
    if (!pcsId && !title) return null;
    const label = title || `Card #${pcsId}`;
    if (!pcsId) return { act: "skip", why: "No PC Sportscards card #", label };
    if (seen.has(pcsId)) return { act: "skip", why: "Same card # twice in the file", label };
    seen.add(pcsId);
    const kind = m.status >= 0 ? pcsStatus(g(r, "status")) : "live";
    if (!kind) return { act: "skip", why: `Status “${g(r, "status")}”`, label };
    const status = kind === "received" ? "sold" : kind;
    const pcsPaid = isoDay(g(r, "paidDate")), soldDate = isoDay(g(r, "soldDate")) || pcsPaid;
    const price = money2(g(r, "price")), net = money2(g(r, "net"));
    const gm = title.match(/\b(PSA|SGC|BGS|CGC|TAG|HGA)\s*(\d+(?:\.\d)?|Authentic|Auth)\b/i);
    const saleish = status === "sold" || status === "awaiting" || status === "cancelled";
    const fresh = { pcsId, title, status, listed, soldDate: saleish ? soldDate : "", pcsPaid, price: price || null, net: saleish ? net : null, grade: gm ? `${gm[1].toUpperCase()} ${gm[2]}` : "" };
    // Already sorted into a drop-off: move its status forward, never backward.
    const d = inDrop.get(pcsId);
    if (d) {
      const x = d.lot.items[d.i], patch = {};
      if (moves(x.status, status)) patch.status = status;
      // Paid out, then the sale fell through: record it. Wheelhouse absorbs it unless staff choose to deduct it.
      if (patch.status === "cancelled" && x.status === "paid" && !x.reversal) patch.reversal = { date: today(), amount: Math.round((itemShare(x, custById(d.lot.cust), d.lot) || 0) * 100) / 100, deduct: false };
      if (price && price !== x.price && x.status !== "cancelled") patch.price = price;
      if (saleish && net && net !== x.net && x.status !== "paid" && x.status !== "cancelled") patch.net = net;
      if (saleish && soldDate && !x.soldDate) patch.soldDate = soldDate;
      if (pcsPaid && !x.pcsPaid) patch.pcsPaid = pcsPaid;
      if (!Object.keys(patch).length) return { act: "skip", why: "No change", label, same: true };
      return { act: "item", lot: d.lot, i: d.i, patch, label, change: patch.reversal ? `Sale reversed after payout (${money(patch.reversal.amount)}, absorbed by Wheelhouse)` : patch.status ? `${ITEM_STAT[x.status]} → ${ITEM_STAT[patch.status]}` : "sale details" };
    }
    const old = asCard.get(pcsId);
    if (old) return { act: "skip", why: old.status === "removed" ? `Removed earlier (SKU ${old.sku})` : `Already a card (SKU ${old.sku})`, label, same: true };
    const p = inPool.get(pcsId);
    if (p) {
      const changed = moves(p.status, status) || (price && price !== p.price) || (saleish && net !== p.net);
      return changed ? { act: "poolupd", row: { ...p, ...fresh, hidden: p.hidden || false }, label, change: "updated in the unsorted list" } : { act: "skip", why: "Already in the unsorted list", label, same: true };
    }
    if (kind === "received" && pcsPaid && pcsPaid.slice(0, 10) < cutoff) return { act: "skip", why: "Paid before the cutoff (in an earlier monthly payout)", label, early: true };
    return { act: "pool", row: fresh, label };
  }).filter(Boolean);
  // Relists: when a sale is cancelled, PC Sportscards lists the same card again under a new card # with the exact same title.
  // Match those up so the relist lands in the same drop-off instead of the sorting list.
  const cancelled = [];
  S.all.filter(l => isDropoff(l) && l.status !== "removed").forEach(l => (l.items || []).forEach((x, i) => {
    const p = plan.find(q => q.act === "item" && q.lot.id === l.id && q.i === i);
    const st = p?.patch.status || x.status;
    if (st === "cancelled" && !x.relistedAs) cancelled.push({ lot: l, i, x: { ...x, ...(p?.patch || {}) } });
  }));
  if (cancelled.length) {
    const fromPool = (S.pool || []).filter(r => !r.hidden).map(r => ({ row: r, pooled: true }));
    const cands = [...plan.filter(q => q.act === "pool").map(q => ({ row: q.row, q })), ...fromPool];
    const taken = new Set();
    cancelled.sort((a, b) => (a.x.soldDate || "").localeCompare(b.x.soldDate || "")).forEach(c => {
      const t = normTitle(c.x.title), after = (c.x.soldDate || c.x.listed || "").slice(0, 10);
      const m = cands.filter(k => !taken.has(k.row.pcsId) && k.row.pcsId !== c.x.pcsId && normTitle(k.row.title) === t && (k.row.listed || "") >= after)
        .sort((a, b) => (a.row.listed || "").localeCompare(b.row.listed || ""))[0];
      if (!m) return;
      taken.add(m.row.pcsId);
      const entry = { act: "relist", lot: c.lot, i: c.i, oldId: c.x.pcsId, row: { ...m.row, relistOf: c.x.pcsId, hidden: undefined }, pooled: !!m.pooled, label: m.row.title };
      if (m.q) Object.assign(m.q, entry); else plan.push(entry);
    });
  }
  return plan;
}
function renderPcsImport() {
  $("#i-batchwrap").hidden = true; $("#i-unmwrap").hidden = true; $("#i-pcswrap").hidden = false;
  $("#i-help").textContent = "New cards go into the “Sort PC Sportscards cards” list, where you add each customer’s drop-off to its own SKU. Cards you’ve already sorted get their listed, sold and payout details updated. Matching uses PC Sportscards’ card #.";
  $("#i-head").innerHTML = "<tr><th>Result</th><th>Card</th><th>Status</th><th>Sale</th></tr>";
  if (!S.hist) { $("#i-sum").textContent = "Checking for cards already in the system…"; $("#i-prev").innerHTML = ""; $("#i-go").disabled = true; return; }
  const plan = planPcs(), n = a => plan.filter(p => p.act === a).length;
  const recent = parseInt($("#i-recent").value, 10) || 0;
  const flagN = st => plan.filter(p => p.act === "item" && p.patch.status === st).length;
  $("#i-sum").innerHTML = `Read the newest ${(recent ? Math.min(recent, imp.rows.length) : imp.rows.length).toLocaleString()} of ${imp.rows.length.toLocaleString()} rows · <span class="act-new">${n("pool")} new to sort</span> · <span class="act-upd">${n("item")} updates to sorted cards</span>${n("relist") ? ` · <span class="act-upd">${n("relist")} relisted cards matched to their drop-off</span>` : ""}${flagN("awaiting") ? ` · <span class="need">${flagN("awaiting")} sold, awaiting payment</span>` : ""}${flagN("cancelled") ? ` · <span class="need">${flagN("cancelled")} sales cancelled</span>` : ""}${plan.filter(p => p.patch?.reversal).length ? ` · <span class="need">${plan.filter(p => p.patch?.reversal).length} reversed after payout</span>` : ""}${n("poolupd") ? ` · ${n("poolupd")} updates to unsorted cards` : ""} · ${plan.filter(p => p.same).length} unchanged · <span class="act-skip">${plan.filter(p => p.early).length} paid before the cutoff</span>`;
  const order = { item: 0, relist: 0, pool: 1, poolupd: 2, skip: 3 };
  $("#i-prev").innerHTML = [...plan].sort((a, b) => order[a.act] - order[b.act]).map(p => {
    const r = p.row;
    const act = p.act === "pool" ? `<span class="act-new">New · to sort</span>` : p.act === "item" ? `<span class="act-upd">SKU ${esc(p.lot.sku)}: ${esc(p.change)}</span>` : p.act === "relist" ? `<span class="act-upd">SKU ${esc(p.lot.sku)}: relist of PC #${esc(p.oldId)}</span>` : p.act === "poolupd" ? `<span class="act-upd">Unsorted: updated</span>` : `<span class="act-skip">Skip: ${esc(p.why)}</span>`;
    const st = r ? ITEM_STAT[r.status] : p.patch?.status ? ITEM_STAT[p.patch.status] : "";
    const sale = r && (r.status === "sold" || r.status === "awaiting") ? `${money(r.price)}<div class="cert">${money(r.net)} after fees</div>` : "";
    return `<tr><td>${act}</td><td class="title">${esc(p.label)}</td><td>${st}</td><td class="num">${sale}</td></tr>`;
  }).join("");
  const go = n("pool") + n("item") + n("poolupd") + n("relist");
  $("#i-go").disabled = !go;
  $("#i-go").textContent = go ? (n("pool") ? `Add ${n("pool")} to the sorting list` : "Save updates") + (n("item") + n("relist") ? ` and update ${n("item") + n("relist")} sorted cards` : "") : "Nothing new";
}
async function runPcsImport() {
  const plan = planPcs();
  const pool = new Map((S.pool || []).map(x => [x.pcsId, x]));
  const added = [];
  plan.forEach(p => { if (p.act === "pool") { pool.set(p.row.pcsId, p.row); added.push(p.row.pcsId); } if (p.act === "poolupd") pool.set(p.row.pcsId, p.row); });
  const byLot = new Map();
  const entry = p => byLot.get(p.lot.id) || byLot.set(p.lot.id, { lot: p.lot, items: p.lot.items.map(x => ({ ...x })) }).get(p.lot.id);
  plan.filter(p => p.act === "item").forEach(p => Object.assign(entry(p).items[p.i], p.patch));
  plan.filter(p => p.act === "relist").forEach(p => {
    const e = entry(p); e.items[p.i].relistedAs = p.row.pcsId;
    const { hidden, ...row } = p.row; e.items.push(row);
    if (p.pooled) pool.delete(p.row.pcsId);
  });
  const ops = [...byLot.values()].map(e => upd(e.lot.id, dropPatch(e.items)));
  const updated = [...byLot.values()].map(e => ({ id: e.lot.id, before: { items: e.lot.items, status: e.lot.status, price: e.lot.price ?? null, lotCount: e.lot.lotCount ?? null } }));
  for (let i = 0; i < ops.length; i += 400) await commit(ops.slice(i, i + 400));
  if (added.length || plan.some(p => p.act === "poolupd" || (p.act === "relist" && p.pooled))) await savePool([...pool.values()]);
  await logImport({ kind: "pcs", file: imp.file, created: [], updated, poolAdded: added });
  return { added: added.length, lots: byLot.size, items: plan.filter(p => p.act === "item" || p.act === "relist").length };
}
function renderFanImport() {
  $("#i-batchwrap").hidden = false; $("#i-unmwrap").hidden = false;
  $("#i-help").textContent = "Only the link, cert #, card title and grade are read. Everything else in the export is ignored. Each row is matched to a card you already entered, by cert number first, then by exact title. CGC 0 means ungraded.";
  $("#i-head").innerHTML = "<tr><th>Result</th><th>Card</th><th>Grade</th><th>Consignor</th></tr>";
  const plan = planFan(), n = a => plan.filter(p => p.act === a).length;
  const unassigned = plan.filter(p => p.act === "new" && !p.data.cust).length;
  $("#i-sum").innerHTML = `<span class="act-upd">${n("update")} matched and linked</span> · <span class="act-new">${n("new")} not entered yet</span> · <span class="act-skip">${n("skip")} skipped</span>${unassigned ? ` · <span class="need">${unassigned} will need a consignor</span>` : ""}`;
  const order = { update: 0, new: 1, skip: 2 };
  $("#i-prev").innerHTML = [...plan].sort((a, b) => order[a.act] - order[b.act]).map(p => {
    const c = p.act === "update" ? custById(p.target.cust) : p.data ? custById(p.data.cust) : null;
    const act = p.act === "update" ? `<span class="act-upd">Links SKU ${esc(p.target.sku)}</span><div class="cert">matched by ${p.how}</div>` : p.act === "new" ? `<span class="act-new">New · SKU ${p.data.sku}</span>` : `<span class="act-skip">Skip: ${esc(p.why)}</span>`;
    const gl = p.act === "update" ? { grade: p.patch.grade || p.target.grade, cert: p.patch.cert || p.target.cert } : p.data;
    return `<tr><td>${act}</td><td class="title">${esc(p.label)}</td><td>${gl ? gradeHtml(gl, true) : ""}</td><td>${p.act === "skip" ? "" : c ? esc(c.name) : '<span class="need">Needs consignor</span>'}${p.warn ? `<div class="cert" style="white-space:normal">${esc(p.warn)}</div>` : ""}</td></tr>`;
  }).join("");
  const go = n("update") + n("new");
  $("#i-go").disabled = !go;
  $("#i-go").textContent = go ? `Link ${n("update")} card${n("update") === 1 ? "" : "s"}` + (n("new") ? ` and add ${n("new")}` : "") : "Nothing to import";
}
const isTrue = v => /^(true|yes|y|1|x)$/i.test(String(v || "").trim());
const gradeish = v => /\b(PSA|SGC|BGS|CGC|HGA|TAG|ISA|GMA|Beckett|Ungraded|Encased|Raw|Auth)/i.test(v || "");
const isoDay = v => { const t = Date.parse(v || ""); return isNaN(t) ? "" : new Date(t).toISOString(); };
function platFromShelf(v) {
  v = String(v || "").toLowerCase();
  if (v.includes("fanatics")) return "fan";
  if (/\bpcs?\b|pc sports/.test(v)) return "pcs";
  if (v.includes("goldin")) return "goldin";
  if (/in[ -]?store|wheelhouse/.test(v)) return "store";
  if (v.includes("shibe")) return "shibe";
  return "other";
}
function planHistory() {
  const m = imp.map, countUnpaid = $("#i-unpaid").checked;
  const byCode = new Map(S.customers.map(c => [String(c.code || "").toUpperCase(), c]));
  const bySku = new Map(S.all.map(l => [l.sku, l]));
  const seen = new Set(), stats = { unpaid: 0, unpaidAmt: 0, unpaidRecent: 0, unpaidRecentAmt: 0, retail: 0, maxSku: 0 };
  const yr = String(new Date().getFullYear());
  const plan = imp.rows.map(r => {
    const g = k => m[k] >= 0 ? String(r[m[k]] ?? "").trim() : "";
    const skuRaw = g("sku").replace(/\D/g, "");
    if (!skuRaw && !g("title") && !g("desc")) return null;
    const sku = skuRaw ? pad6(skuRaw) : "";
    const label = [g("brand"), g("desc")].filter(Boolean).join(" ") || g("title") || `SKU ${sku}`;
    if (/retail/i.test(g("invType"))) { stats.retail++; return { act: "skip", why: "Wheelhouse retail inventory", label, sku }; }
    if (!sku) return { act: "skip", why: "No SKU", label };
    if (seen.has(sku)) return { act: "skip", why: "Same SKU twice in the file", label, sku };
    seen.add(sku);
    const st = g("status").toLowerCase();
    const paidFlag = isTrue(g("paid"));
    const portion = money2(g("portion")), sale = money2(g("salePrice"));
    let status;
    if (/sold/.test(st)) {
      if (!paidFlag) {
        stats.unpaid++; stats.unpaidAmt += portion;
        if (g("soldDate").startsWith(yr)) { stats.unpaidRecent++; stats.unpaidRecentAmt += portion; }
      }
      status = paidFlag || !countUnpaid ? "paid" : "sold";
    } else if (/return/.test(st)) status = "returned";
    else if (/active/.test(st)) status = "curating";
    else return { act: "skip", why: st ? `Status “${g("status")}”` : "No status", label, sku };
    const ex = bySku.get(sku);
    const lotN = (g("size").match(/(\d+)\s*cards?/i) || [])[1];
    const period = g("auction"), lotCount = lotN ? parseInt(lotN, 10) : null;
    if (ex && ex.src === "consigncloud" && ((period && !ex.period) || (lotCount && !ex.lotCount))) {
      const patch = {}; if (period && !ex.period) patch.period = period; if (lotCount && !ex.lotCount) patch.lotCount = lotCount;
      return { act: "update", target: ex, patch, label: ex.title, sku, dup: true, status, added: isoDay(g("created")) };
    }
    if (ex) return { act: "skip", why: ex.src === "consigncloud" ? "Already imported" : `SKU already used by “${ex.title}” in the new app`, label, sku, clash: ex.src !== "consigncloud", dup: ex.src === "consigncloud", status, added: isoDay(g("created")) };
    const c = byCode.get(g("account").toUpperCase());
    // Older rows keep the grade in Size and the card number in Color.
    const graw = g("grade") || (gradeish(g("size")) ? g("size") : "");
    const gm = graw.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
    const grade = normGrade(gm ? gm[1] : graw), cert = gm ? gm[2].trim() : "";
    const cardno = g("cardno") || (!g("grade") ? g("color") : "");
    const lot = g("size") && !gradeish(g("size")) ? ` (${g("size")})` : "";
    const base = [g("brand"), g("desc"), g("details")].filter(Boolean).join(" ") || g("title");
    const title = base + (cardno ? ` #${cardno.replace(/^#/, "")}` : "") + lot;
    const plat = platFromShelf(g("shelf"));
    const sold = status === "paid" || status === "sold";
    const tag = money2(g("tagPrice"));
    stats.maxSku = Math.max(stats.maxSku, parseInt(sku, 10));
    return {
      act: "new", label: title, sku, status, cust: c, warn: c ? "" : `Consignor ${g("account") || "(blank)"} isn’t in the system`,
      data: {
        sku, cust: c ? c.id : "", custEmail: c ? (c.email || "") : "", batch: "", plat, url: "", item: "", title, grade, cert,
        format: plat === "fan" || plat === "pcs" ? "auction" : "bin",
        price: sold ? sale : tag > 1 ? tag : null, ...(sold ? { payout: portion } : {}),
        ends: "", status, soldDate: sold ? isoDay(g("soldDate")) : "", added: isoDay(g("created")) || now(), src: "consigncloud",
        ...(period ? { period } : {}), ...(lotCount ? { lotCount } : {}),
      },
    };
  }).filter(Boolean);
  // Optional limit: keep the newest cards by date added; cards still in play always come in.
  const limit = parseInt($("#i-limit").value, 10) || 0;
  // Ranked across the whole file (including cards already brought in), so re-uploading never pulls in older cards.
  if (limit) {
    const cands = plan.filter(p => p.act === "new" || p.dup);
    const addedOf = p => (p.data ? p.data.added : p.added) || "";
    const keep = new Set(cands.filter(p => !PAST.includes(p.status)));
    cands.filter(p => PAST.includes(p.status)).sort((a, b) => addedOf(b).localeCompare(addedOf(a))).slice(0, Math.max(0, limit - keep.size)).forEach(p => keep.add(p));
    plan.forEach(p => { if (p.act === "new" && !keep.has(p)) { p.act = "skip"; p.why = "Older than the most recent " + limit.toLocaleString(); p.old = true; } });
  }
  return { plan, stats };
}
function renderHistImport() {
  $("#i-batchwrap").hidden = true; $("#i-optwrap").hidden = false; $("#i-limitwrap").hidden = false;
  $("#i-help").textContent = "Columns are matched to the old system’s item export. Wheelhouse retail inventory is left out. Each card keeps its original SKU, sale price and the exact amount the consignor received. Re-uploading the file skips cards already brought in.";
  $("#i-head").innerHTML = "<tr><th>Result</th><th>Card</th><th>Grade</th><th>Consignor</th><th>Sale</th></tr>";
  if (!S.hist) { $("#i-sum").textContent = "Checking for cards already in the system…"; $("#i-prev").innerHTML = ""; $("#i-go").disabled = true; return; }
  const { plan, stats } = planHistory();
  const fresh = plan.filter(p => p.act === "new"), n = st => fresh.filter(p => p.status === st).length, ups = plan.filter(p => p.act === "update").length;
  const noCust = fresh.filter(p => !p.data.cust).length, clash = plan.filter(p => p.clash).length;
  $("#i-unpaid-note").textContent = stats.unpaid ? ` The file marks ${stats.unpaid.toLocaleString()} sold cards as not paid (${money(stats.unpaidAmt)} to consignors), mostly from past years. Leave this off to treat them as paid out, so customers only see what’s owed on their consignor record. ${stats.unpaidRecent} of them sold this year (${money(stats.unpaidRecentAmt)}).` : "";
  $("#i-sum").innerHTML = `<span class="act-new">${fresh.length.toLocaleString()} cards to bring in</span>: ${n("paid").toLocaleString()} paid out, ${n("sold")} sold awaiting payout, ${n("returned")} returned, ${n("curating")} still out (shown as Being curated until linked) · <span class="act-skip">${(plan.length - fresh.length).toLocaleString()} skipped</span> (${stats.retail.toLocaleString()} retail${plan.some(p => p.old) ? `, ${plan.filter(p => p.old).length.toLocaleString()} older than your limit` : ""})${noCust ? ` · <span class="need">${noCust} without a matching consignor</span>` : ""}${clash ? ` · <span class="need">${clash} SKUs already used by cards you added in the new app. Delete or renumber those cards first.</span>` : ""}`;
  const order = p => p.act === "new" ? (p.warn ? 0 : 1) : p.clash ? 0 : 2;
  $("#i-prev").innerHTML = [...plan].sort((a, b) => order(a) - order(b)).map(p => {
    const d = p.data;
    const act = p.act === "new" ? `<span class="act-new">SKU ${esc(p.sku)} · ${STAT[p.status]}</span>` : p.act === "update" ? `<span class="act-upd">Updates SKU ${esc(p.sku)}</span>` : `<span class="act-skip">Skip: ${esc(p.why)}</span>`;
    return `<tr><td>${act}</td><td class="title">${esc(p.label)}${d ? `<div class="cert">${PLAT[d.plat]}${d.period ? ` · ${esc(d.period)}` : ""}${d.lotCount ? ` · ${d.lotCount} cards` : ""}</div>` : ""}</td><td>${d ? gradeHtml(d, true) : ""}</td><td>${d ? (p.cust ? esc(p.cust.name) : '<span class="need">Not found</span>') : ""}${p.warn ? `<div class="cert" style="white-space:normal">${esc(p.warn)}</div>` : ""}</td><td class="num">${d && d.payout != null ? `${money(d.price)}<div class="cert">${money(d.payout)} to consignor</div>` : ""}</td></tr>`;
  }).join("");
  if (ups) $("#i-sum").innerHTML += ` · <span class="act-upd">${ups.toLocaleString()} already-imported cards get their payout month or lot size</span>`;
  $("#i-go").disabled = !fresh.length && !ups;
  $("#i-go").textContent = fresh.length ? `Bring in ${fresh.length.toLocaleString()} cards` : ups ? `Update ${ups.toLocaleString()} cards` : "Nothing to import";
}
function renderCustImport() {
  $("#i-batchwrap").hidden = true;
  $("#i-help").textContent = "These were matched from your file’s headers. Fix any that are wrong. Payout info is read from both Address Line 1 and Payment Method, and a street address with no Venmo or PayPal becomes a check. People already in the system (same email) are skipped, so you can upload the same list again safely.";
  $("#i-head").innerHTML = "<tr><th>Result</th><th>Name</th><th>Email</th><th>Split</th><th>Paid by</th><th>Payable</th></tr>";
  const plan = planCust(), n = a => plan.filter(p => p.act === a).length;
  const fresh = plan.filter(p => p.act === "new");
  const noEmail = fresh.filter(p => !p.data.email).length, noPay = fresh.filter(p => !p.data.payMethod).length, owed = fresh.reduce((s, p) => s + (p.data.payable || 0), 0);
  $("#i-sum").innerHTML = `<span class="act-new">${n("new")} new consignor${n("new") === 1 ? "" : "s"}</span> · <span class="act-skip">${n("skip")} skipped</span>${noEmail ? ` · <span class="need">${noEmail} without an email</span>` : ""}${noPay ? ` · <span class="need">${noPay} without a payout method</span>` : ""}${owed ? ` · ${money(owed)} payable carried over` : ""}`;
  $("#i-prev").innerHTML = plan.map(p => {
    const d = p.data;
    const act = p.act === "new" ? `<span class="act-new">New · ${esc(d.code)}</span>` : `<span class="act-skip">Skip: ${esc(p.why)}</span>`;
    return `<tr><td>${act}</td><td class="title">${esc(p.label)}${d && d.phone ? `<div class="cert">${esc(d.phone)}</div>` : ""}</td><td style="overflow-wrap:anywhere">${esc(p.email || "")}${p.warn ? `<div class="cert" style="white-space:normal">${esc(p.warn)}</div>` : ""}</td><td class="num">${d ? d.rate + "%" : ""}</td><td style="max-width:220px;overflow-wrap:anywhere">${d ? esc(payLine(d)) : ""}</td><td class="num">${d && d.payable ? money(d.payable) : ""}</td></tr>`;
  }).join("");
  $("#i-go").disabled = !n("new");
  $("#i-go").textContent = n("new") ? `Add ${n("new")} consignor${n("new") === 1 ? "" : "s"}` : "Nothing to add";
}
function renderImport() {
  const box = $("#i-map");
  if (!imp) { box.hidden = true; return; }
  box.hidden = false; const type = itype();
  if (!$("#i-fields").contains(document.activeElement)) {
    $("#i-fields").innerHTML = fieldsFor(type).map(f => `<div class="f"><label for="map-${f.k}">${f.label}</label><select id="map-${f.k}" data-k="${f.k}"><option value="-1">Not in file</option>${imp.headers.map((h, i) => `<option value="${i}"${imp.map[f.k] === i ? " selected" : ""}>${esc(h)}</option>`).join("")}</select></div>`).join("");
  }
  if (document.activeElement !== $("#i-batch")) $("#i-batch").innerHTML = batchOptions($("#i-batch").value, '<option value="">No batch</option>');
  $("#i-platwrap").hidden = true; $("#i-optwrap").hidden = type !== "hist"; $("#i-limitwrap").hidden = type !== "hist"; $("#i-pcswrap").hidden = type !== "pcs";
  if (type === "hist") return renderHistImport();
  if (type === "cust") return renderCustImport();
  if (type === "pcs") return renderPcsImport();
  if (type === "fan") return renderFanImport();
  $("#i-batchwrap").hidden = false; $("#i-unmwrap").hidden = true; $("#i-platwrap").hidden = false;
  $("#i-help").textContent = "These were matched from your file’s headers. Fix any that are wrong. Cards already in the system (same eBay item #) get their price and status updated instead of being added twice.";
  $("#i-head").innerHTML = "<tr><th>Result</th><th>Card</th><th>Grade</th><th>Price</th><th>Consignor</th></tr>";
  const plan = planImport(), n = a => plan.filter(p => p.act === a).length;
  const unassigned = plan.filter(p => p.act === "new" && !p.data.cust).length;
  $("#i-sum").innerHTML = `<span class="act-new">${n("new")} new</span> · <span class="act-upd">${n("update")} update cards already listed</span> · <span class="act-skip">${n("skip")} skipped</span>${unassigned ? ` · <span class="need">${unassigned} will need a consignor</span>` : ""}`;
  $("#i-prev").innerHTML = plan.map(p => {
    const d = p.data, c = d && custById(d.cust);
    const act = p.act === "new" ? `<span class="act-new">New · SKU ${d.sku}${p.auto ? "*" : ""}</span>` : p.act === "update" ? `<span class="act-upd">Updates SKU ${esc(p.target.sku)}</span>` : `<span class="act-skip">Skip: ${esc(p.why)}</span>`;
    const who = d ? (c ? esc(c.name) : '<span class="need">Needs consignor</span>') : "";
    return `<tr><td>${act}</td><td class="title">${esc(p.label)}</td><td>${d ? gradeHtml(d, true) : ""}</td><td class="num">${d ? money(d.price) : p.act === "update" ? money(p.price) : ""}</td><td>${who}${p.warn ? `<div class="cert">${esc(p.warn)}</div>` : ""}</td></tr>`;
  }).join("");
  const go = n("new") + n("update");
  $("#i-go").disabled = !go;
  $("#i-go").textContent = go ? `Import ${n("new")} new` + (n("update") ? ` and update ${n("update")}` : "") : "Nothing to import";
}
function closeImport() { imp = null; $("#i-file").value = ""; $("#drop-t").innerHTML = "<b>Choose a file</b> or drop it here"; renderImport(); }
$("#i-file").addEventListener("change", e => readFile(e.target.files[0]));
const drop = $("#drop");
["dragenter", "dragover"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, () => drop.classList.remove("over")));
drop.addEventListener("drop", e => { e.preventDefault(); readFile(e.dataTransfer.files[0]); });
document.querySelectorAll('input[name="itype"]').forEach(r => r.addEventListener("change", () => { if (imp) { imp.map = guessMap(imp.headers, itype()); if (itype() !== "cust") loadHistory().then(() => renderImport()); renderImport(); } }));
$("#i-fields").addEventListener("change", e => { const k = e.target.dataset.k; if (k) { imp.map[k] = parseInt(e.target.value, 10); e.target.blur(); renderImport(); } });
$("#i-batch").addEventListener("change", e => { e.target.blur(); renderImport(); });
$("#i-plat").addEventListener("change", e => { e.target.blur(); renderImport(); });
$("#i-unm").addEventListener("change", e => { e.target.blur(); renderImport(); });
$("#i-cancel").addEventListener("click", () => { closeImport(); $("#i-msg").textContent = ""; });
$("#i-unpaid").addEventListener("change", () => renderImport());
/* import history and undo */
const KIND = { full: "Wheelhouse sheet", pcs: "PC Sportscards export", fan: "Fanatics export", hist: "Consignment history" };
async function logImport(entry) {
  if (!entry.created.length && !entry.updated.length && !entry.poolAdded?.length) return;
  try { await setDoc(doc(db, "meta", "imp-" + Date.now()), { ...entry, at: now(), by: me, undone: false }); } catch (e) { console.error(e); }
}
let undoArm = "";
function renderImports() {
  const list = (S.imports || []).slice(0, 6);
  $("#imp-log").hidden = !list.length;
  if ($("#imp-fold-n")) $("#imp-fold-n").textContent = `(${list.length})`;
  $("#imp-rows").innerHTML = list.map(x => `<div class="staff-row"><span><b>${esc(KIND[x.kind] || "Import")}</b> · ${esc(x.file || "")} · ${new Date(x.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}<span class="muted"> · ${x.created.length + (x.poolAdded?.length || 0)} added${x.updated.length ? `, ${x.updated.length} updated` : ""}</span></span>${x.undone ? `<span class="muted" style="font-size:12px">Undone. Added cards are in the Removed tab.</span>` : `<button class="btn ghost sm" type="button" data-undo="${x.id}">${undoArm === x.id ? `Click again to undo` : "Undo"}</button>`}</div>`).join("");
}
$("#imp-rows").addEventListener("click", async e => {
  const id = e.target.dataset.undo; if (!id) return;
  if (undoArm !== id) { undoArm = id; renderImports(); return; }
  undoArm = "";
  const x = S.imports.find(i => i.id === id); if (!x) return;
  e.target.disabled = true; e.target.textContent = "Undoing…";
  const ok = await guarded($("#i-msg"), async () => {
    const ops = [
      ...x.created.map(c => upd(c.id, { status: "removed", prevStatus: c.status || "live", removedAt: now(), removedBy: me })),
      ...x.updated.map(u => upd(u.id, u.before)),
    ];
    for (let i = 0; i < ops.length; i += 400) await commit(ops.slice(i, i + 400));
    if (x.poolAdded?.length) { const drop = new Set(x.poolAdded); await savePool((S.pool || []).filter(r => !drop.has(r.pcsId))); }
    await updateDoc(doc(db, "meta", id), { undone: true, undoneAt: now(), undoneBy: me });
    return true;
  });
  if (ok) $("#i-msg").textContent = x.poolAdded?.length ? `Undid that import: ${x.poolAdded.length} cards taken off the sorting list${x.updated.length ? ` and ${x.updated.length} drop-offs put back` : ""}.` : `Undid that import: ${plural(x.created.length)} moved to the Removed tab${x.updated.length ? ` and ${x.updated.length} changes put back` : ""}. To reverse this, open the Removed tab and restore them.`;
  else renderImports();
});
$("#i-limit").addEventListener("change", e => { e.target.blur(); renderImport(); });
$("#i-recent").addEventListener("change", e => { e.target.blur(); renderImport(); });
$("#i-cutoff").addEventListener("change", () => renderImport());
$("#i-go").addEventListener("click", async () => {
  if (itype() === "hist") {
    await loadHistory();
    const { plan, stats } = planHistory(), fresh = plan.filter(p => p.act === "new"), ups = plan.filter(p => p.act === "update");
    $("#i-go").disabled = true; importing = true;
    const ok = await guarded($("#i-msg"), async () => {
      for (let i = 0; i < fresh.length; i += 400) {
        $("#i-msg").textContent = `Bringing in cards… ${Math.min(i + 400, fresh.length).toLocaleString()} of ${fresh.length.toLocaleString()}`;
        await commit(fresh.slice(i, i + 400).map(p => ["set", doc(db, "listings", "cc-" + p.sku), { ...p.data, addedBy: me, updatedAt: serverTimestamp() }]));
      }
      for (let i = 0; i < ups.length; i += 400) await commit(ups.slice(i, i + 400).map(p => upd(p.target.id, p.patch)));
      await logImport({ kind: "hist", file: imp.file, created: fresh.map(p => ({ id: "cc-" + p.sku, status: p.data.status })), updated: ups.map(p => ({ id: p.target.id, before: Object.fromEntries(Object.keys(p.patch).map(k => [k, p.target[k] ?? null])) })) });
      await bump("sku", Math.max(stats.maxSku, maxSku()));
      return true;
    });
    importing = false;
    if (!ok) { $("#i-go").disabled = false; return; }
    closeImport();
    const noCust = fresh.filter(p => !p.data.cust).length;
    $("#i-msg").textContent = `Brought in ${fresh.length.toLocaleString()} cards${ups.length ? ` and updated ${ups.length.toLocaleString()}` : ""}. New cards will be numbered from SKU ${pad6(Math.max(stats.maxSku, maxSku()) + 1)}.` + (noCust ? ` ${noCust} have no matching consignor. Add that consignor, then assign them from the card list (filter: Needs consignor).` : "");
    return;
  }
  if (itype() === "cust") {
    const fresh = planCust().filter(p => p.act === "new");
    $("#i-go").disabled = true; $("#i-msg").textContent = `Adding ${fresh.length} consignors…`;
    const done = await guarded($("#i-msg"), async () => {
      await commit(fresh.map(p => ["set", doc(col("customers")), { ...p.data, createdAt: serverTimestamp(), createdBy: me }]));
      return true;
    });
    if (!done) { $("#i-go").disabled = false; return; }
    closeImport();
    const noEmail = fresh.filter(p => !p.data.email).length;
    $("#i-msg").textContent = `Added ${fresh.length} consignor${fresh.length === 1 ? "" : "s"}. To see their cards, each one goes to wheelhousecards.github.io/consignment, chooses “Create account”, and uses the email you have on file for them.` + (noEmail ? ` ${noEmail} have no email yet. Add one with Edit in the Consignors list before they can sign in.` : "");
    return;
  }
  await loadHistory();
  const plan = itype() === "fan" ? planFan() : itype() === "pcs" ? planPcs() : planImport();
  const fresh = plan.filter(p => p.act === "new"), ups = plan.filter(p => p.act === "update");
  $("#i-go").disabled = true; $("#i-msg").textContent = "Importing…";
  if (itype() === "pcs") {
    const r = await guarded($("#i-msg"), runPcsImport);
    if (!r) { $("#i-go").disabled = false; return; }
    closeImport();
    $("#i-msg").textContent = `Added ${r.added} cards to the sorting list` + (r.items ? ` and updated ${r.items} cards in ${r.lots} drop-off SKU${r.lots === 1 ? "" : "s"}` : "") + ".";
    if (r.added) reveal($("#pcsort"), { block: "start" });
    return;
  }
  // Auction end dates that came in with the sheet also fill the Fanatics auction end-dates panel.
  if (itype() === "fan") {
    const add = {}; plan.forEach(p => { if (p.period && p.ends && isAuctionNo(p.period)) add[p.period] = p.ends; });
    if (Object.keys(add).length) { try { const ends = { ...(S.fanEnds || {}), ...add }; await setDoc(doc(db, "meta", "fanAuctions"), { ends, updatedAt: now() }); S.fanEnds = ends; } catch (e) { console.error(e); } }
  }
  const res = await guarded($("#i-msg"), async () => {
    const autos = fresh.filter(p => p.auto), explicit = fresh.filter(p => !p.auto).map(p => parseInt(p.data.sku, 10));
    const floor = Math.max(maxSku(), ...explicit, 0);
    if (autos.length) {
      const taken = new Set([...S.all.map(l => l.sku), ...fresh.filter(p => !p.auto).map(p => p.data.sku)]);
      let n = await reserve("sku", autos.length, floor);
      autos.forEach(p => { while (taken.has(pad6(n))) n++; p.data.sku = pad6(n++); taken.add(p.data.sku); });
      await bump("sku", n - 1);
    } else if (explicit.length) await bump("sku", Math.max(...explicit));
    if (fresh.some(p => p.data.cust === "__house")) { const hid = await ensureHouse(); fresh.forEach(p => { if (p.data.cust === "__house") p.data.cust = hid; }); }
    const ops = [];
    fresh.forEach(p => ops.push(["set", doc(col("listings")), { ...p.data, custEmail: emailOf(p.data.cust), added: now(), addedBy: me, updatedAt: serverTimestamp() }]));
    const before = [];
    const keep = (t, data) => before.push({ id: t.id, before: Object.fromEntries(Object.keys(data).map(k => [k, t[k] ?? null])) });
    ups.forEach(p => {
      if (p.patch) { keep(p.target, p.patch); ops.push(upd(p.target.id, p.patch)); return; }
      const t = p.target, data = {};
      if (p.price != null) data.price = p.price;
      if (p.period) { data.period = p.period; data.ends = endsFor(p.period, p.target); }
      if (p.status) { data.status = p.status; if ((p.status === "sold" || p.status === "paid") && !t.soldDate) data.soldDate = now(); }
      if (p.cust) { data.cust = p.cust; data.custEmail = emailOf(p.cust); }
      if (p.batch) data.batch = p.batch;
      keep(t, data);
      ops.push(upd(t.id, data));
    });
    await commit(ops);
    await logImport({ kind: itype(), file: imp.file, created: fresh.map((p, i) => ({ id: ops[i][1].id, status: p.data.status })), updated: before });
    return { refs: ops.slice(0, fresh.length).map(o => o[1].id), unassigned: fresh.map((p, i) => !p.data.cust ? ops[i][1].id : null).filter(Boolean) };
  });
  if (!res) { $("#i-go").disabled = false; return; }
  closeImport();
  let msg = itype() === "fan"
    ? `Linked ${plural(ups.length)}` + (fresh.length ? ` and added ${fresh.length} that weren’t entered yet` : "") + ". Linked cards are now live on each customer’s page."
    : `Imported ${plural(fresh.length)}` + (ups.length ? ` and updated ${ups.length}` : "") + ".";
  if (res.unassigned.length) {
    ["#f-q", "#f-plat", "#f-st", "#f-batch"].forEach(s => { $(s).value = ""; }); $("#f-cust").value = "__none";
    ui.sel = new Set(res.unassigned);
    msg += ` ${plural(res.unassigned.length)} need a consignor. They’re selected in the list below: pick a consignor in the bar and click Assign, or use the dropdown on each row.`;
  }
  $("#i-msg").textContent = msg; renderLedger();
  if (res.unassigned.length) reveal($("#ledger"), { block: "start" });
});

/* ---------- Fanatics sync + Emails to send ----------
   The "Fanatics sync" bookmark runs on fanaticscollect.com in your own signed-in browser. It opens this page (#sync),
   this page sends back the link of every live Fanatics card, the bookmark reads each card's Fanatics page
   (status, hammer / Buy It Now price, sold date, auction #, end date) and posts the results here. This page then
   applies them like a "Fanatics export + links" import (undo-able from Recent imports) and lines up customer emails
   in "Emails to send" for one Send all. Nothing is emailed without that click. */
const FAN_LISTED_START = "2026-12-31"; // "live on Fanatics" emails only for cards that go live from this day on
const SYNC_START = "2026-12-28"; // sold notices and auto-receipts only for sales and drop-offs from this day on
const FAN_ORIGIN = /^https:\/\/(www\.)?fanaticscollect\.com$/;
const SYNC_HEAD = ["Card", "Grade", "Cert #", "Link", "Auction #", "Lot", "Auction ends", "Price", "Status", "Sold date"];
const daysSince = iso => iso ? (Date.now() - Date.parse(String(iso).slice(0, 10) + "T12:00:00")) / 864e5 : Infinity;
const syncBox = createModal();
let syncSrc = null, syncSent = false;
const syncDataReady = () => ["customers", "listings", "batches"].every(k => ready.has(k));
function syncSay(html) { if (!syncBox.isOpen || !$("#sync-out", syncBox.body)) syncBox.open(`<div style="display:grid;gap:12px" id="sync-out"></div>`); $("#sync-out", syncBox.body).innerHTML = html; }
function syncSendUrls() {
  if (!syncSrc || syncSent || !syncDataReady()) return;
  syncSent = true;
  const urls = [...new Set(S.active.filter(l => l.plat === "fan" && l.url && ["live", "curating", "awaitprice", "pending"].includes(l.status)).map(l => l.url.split("?")[0]))];
  try { syncSrc.w.postMessage({ t: "wh-urls", urls }, syncSrc.o); } catch (e) { console.error(e); }
  syncSay(`<h2>Fanatics sync</h2><p>Checking ${urls.length} live Fanatics card${urls.length === 1 ? "" : "s"}${urls.length ? " plus any new listings on your Fanatics page" : ""}. Keep the Fanatics tab open until this finishes.</p><div class="muted" id="sync-prog"></div>`);
}
window.addEventListener("message", e => {
  const d = e.data;
  if (!FAN_ORIGIN.test(e.origin) || !d || typeof d !== "object" || (window.opener && e.source !== window.opener)) return;
  if (d.t === "wh-hello") { syncSrc = { w: e.source, o: e.origin }; syncSendUrls(); }
  else if (d.t === "wh-progress") { const p = syncBox.body && $("#sync-prog", syncBox.body); if (p) p.textContent = `Read ${d.n} of ${d.of} cards…`; }
  else if (d.t === "wh-rows" && Array.isArray(d.rows)) runSync(d.rows.filter(Array.isArray).slice(0, 3000)).catch(err => { console.error(err); syncSay(`<h2>Fanatics sync</h2><p class="need">Something went wrong applying the results. Nothing after the error was saved. Try the bookmark again.</p>`); });
});
if (location.hash === "#sync") { try { history.replaceState(null, "", location.pathname); } catch (err) {} }
setInterval(syncSendUrls, 1000);

async function runSync(rows) {
  await loadHistory();
  // Read the rows exactly like a Fanatics export, with "Cards not on the site" set to leave them out.
  const saved = imp, b = $("#i-batch"), u = $("#i-unm"), bv = b?.value, uv = u?.value;
  imp = { file: "Fanatics sync", headers: SYNC_HEAD, rows: rows.map(r => SYNC_HEAD.map((h, i) => String(r[i] ?? ""))), map: guessMap(SYNC_HEAD, "fan") };
  if (b) b.value = ""; if (u) u.value = "skip";
  let plan; try { plan = planFan(); } finally { imp = saved; if (b) b.value = bv; if (u) u.value = uv; }
  const ups = plan.filter(p => p.act === "update" && p.patch), notOnSite = plan.filter(p => p.act === "skip" && /^Not on the site/.test(p.why));
  const add = {}; plan.forEach(p => { if (p.period && p.ends && isAuctionNo(p.period)) add[p.period] = p.ends; });
  if (Object.keys(add).length) { try { const ends = { ...(S.fanEnds || {}), ...add }; await setDoc(doc(db, "meta", "fanAuctions"), { ends, updatedAt: now() }); S.fanEnds = ends; } catch (e) { console.error(e); } }
  const before = ups.map(p => ({ id: p.target.id, before: Object.fromEntries(Object.keys(p.patch).map(k => [k, p.target[k] ?? null])) }));
  for (let i = 0; i < ups.length; i += 400) await commit(ups.slice(i, i + 400).map(p => upd(p.target.id, p.patch)));
  // Cards in a consignor's folder on Fanatics (e.g. "Consignor: FD-01") that aren't on the site yet are added for that consignor.
  // Wheelhouse's own folders are left alone. A card already on the site (same listing or same cert) is never added twice.
  const fanKey = u => (String(u || "").match(/fanaticscollect\.com\/(weekly|premier|fixed|buy-now)\/([0-9a-z-]+)/i) || []).slice(1).join("/").toLowerCase();
  const digitsOf = v => String(v || "").replace(/\D/g, "").replace(/^0+(?=\d)/, "");
  const haveUrl = new Set(S.all.filter(l => l.url && l.status !== "removed").map(l => fanKey(l.url)).filter(Boolean));
  const haveCert = new Set(S.all.filter(l => l.status !== "removed" && digitsOf(l.cert)).map(l => digitsOf(l.cert)));
  const newCards = [];
  rows.forEach(r => {
    const code = String(r[10] || "").trim().toUpperCase(), url = String(r[3] || "").split("?")[0], c = code && S.customers.find(x => (x.code || "").toUpperCase() === code && !isHouse(x));
    const k = fanKey(url), cert = digitsOf(r[2]), title = String(r[0] || "").trim();
    if (!c || !k || !title || haveUrl.has(k) || (cert && haveCert.has(cert))) return;
    haveUrl.add(k); if (cert) haveCert.add(cert);
    const bin = /\/buy-now\//i.test(url), st = String(r[8] || ""), pr = parseFloat(String(r[7] || "").replace(/[^0-9.]/g, "")), period = String(r[4] || "").toUpperCase();
    const status = /^sold/i.test(st) ? "sold" : /^unsold/i.test(st) ? "unsold" : "live";
    const STOPW = new Set(["the","rc","rookie","card","base","psa","sgc","bgs","cgc","gem","mint","nm","mt","ex","auth","dna","of","auto"]);
    const wordsOf = t => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(x => x && !STOPW.has(x));
    const have = new Set(wordsOf(title));
    const twins = S.listings.filter(l => l.cust === c.id && l.plat === "fan" && !l.url && !isDropoff(l) && ["curating", "awaitprice", "live"].includes(l.status)).filter(l => { const w = wordsOf(l.title); return w.length >= 3 && w.filter(x => have.has(x)).length >= Math.max(3, Math.ceil(w.length * 0.8)); });
    if (twins.length === 1) { newCards.push({ c, link: twins[0], data: null, url, cert: String(r[2] || "").trim(), st, pr, period, bin, r }); return; }
    if (twins.length > 1) return; // more than one possible card: leave it for staff to sort out
    newCards.push({ c, data: { cust: c.id, custEmail: emailOf(c.id), batch: "", plat: "fan", url, item: detect(url)?.item || "", title, grade: normGrade(String(r[1] || "")), cert: String(r[2] || "").trim(),
      format: bin ? "bin" : "auction", price: isNaN(pr) ? null : pr, period: bin ? "BIN" : period, ends: bin ? "" : String(r[6] || "").slice(0, 10), status, ...(status === "live" ? { liveAt: now() } : {}), soldDate: status === "sold" ? String(r[9] || "").slice(0, 10) || today() : "" } });
  });
  const created = [];
  for (const nc of newCards) {
    if (nc.link) {
      const t = nc.link, status = /^sold/i.test(nc.st) ? "sold" : /^unsold/i.test(nc.st) ? "unsold" : "live";
      const patch = { url: nc.url, item: detect(nc.url)?.item || "", status, ...(status === "live" && t.status !== "live" ? { liveAt: now() } : {}), format: nc.bin ? "bin" : "auction", ...(nc.bin ? { period: "BIN", ends: "" } : nc.period ? { period: nc.period, ends: String(nc.r[6] || "").slice(0, 10) } : {}),
        ...(isNaN(nc.pr) ? {} : { price: nc.pr }), ...(status === "sold" ? { soldDate: String(nc.r[9] || "").slice(0, 10) || today() } : {}), ...(!digitsOf(t.cert) && nc.cert ? { cert: nc.cert } : {}) };
      try { before.push({ id: t.id, before: Object.fromEntries(Object.keys(patch).map(k => [k, t[k] ?? null])) }); await commit([upd(t.id, patch)]); ups.push({ act: "update", target: t, patch }); } catch (e) { console.error(e); }
      continue;
    }
    try {
      const sku = pad6(await reserve("sku", 1, maxSku())), ref = doc(col("listings"));
      await setDoc(ref, { ...nc.data, sku, added: now(), addedBy: me, updatedAt: serverTimestamp() });
      S.topSku = Math.max(S.topSku || 0, parseInt(sku, 10)); created.push({ id: ref.id, status: nc.data.status, sku, c: nc.c, title: nc.data.title });
    } catch (e) { console.error(e); }
  }
  await logImport({ kind: "fan", file: `Fanatics sync ${today()}`, created: created.map(x => ({ id: x.id, status: x.status })), updated: before });
  // Paid cards drop off customers' lists a month after their payout (they stay under Archived for staff).
  const toArchive = S.all.filter(l => l.status === "paid" && !isDropoff(l) && l.paidOut && daysSince(l.paidOut) > 31);
  for (let i = 0; i < toArchive.length; i += 400) await commit(toArchive.slice(i, i + 400).map(archivePatch));
  const sold = ups.filter(p => p.patch.status === "sold"), unsold = ups.filter(p => p.patch.status === "unsold"), live = ups.filter(p => p.patch.status === "live");
  const other = ups.length - sold.length - unsold.length - live.length;
  const summary = { at: now(), by: me, checked: rows.length, sold: sold.length, unsold: unsold.length, live: live.length, other, archived: toArchive.length, notOnSite: notOnSite.length, added: created.length };
  try { await setDoc(doc(db, "meta", "sync"), summary); } catch (e) { console.error(e); }
  const line = p => `<li>SKU ${esc(p.target.sku)} · ${esc(custById(p.target.cust)?.name || "No consignor")} · ${esc(p.target.title.length > 60 ? p.target.title.slice(0, 58) + "…" : p.target.title)}${p.patch.status === "sold" ? ` · <b>${money(p.patch.price)}</b>` : ""}</li>`;
  const sec = (title, list, note = "") => list.length ? `<div><b>${title}</b>${note ? `<div class="muted" style="font-size:12px">${note}</div>` : ""}<ul class="ask-list">${list.slice(0, 40).map(line).join("")}${list.length > 40 ? `<li class="muted">and ${list.length - 40} more</li>` : ""}</ul></div>` : "";
  const auto = await autoSendNotices();
  const ob = outboxItems();
  syncSay(`<h2>Fanatics sync done</h2>
    <p>Checked ${rows.length} Fanatics card${rows.length === 1 ? "" : "s"}. ${ups.length || created.length ? `Updated ${plural(ups.length)}${created.length ? ` and added ${plural(created.length)}` : ""} (undo from Recent imports in the import panel).` : "Nothing new to update."}</p>
    ${sec(`Sold (${sold.length})`, sold, "Marked sold at the hammer or Buy It Now price. The customer's share is worked out from it.")}
    ${sec(`Didn’t sell (${unsold.length})`, unsold, "Marked unsold. Relist them or return them to the customer.")}
    ${sec(`Now live (${live.length})`, live)}
    ${created.length ? `<div><b>New consignor cards added (${created.length})</b><div class="muted" style="font-size:12px">Found in a consignor’s folder on Fanatics and added for that consignor.</div><ul class="ask-list">${created.slice(0, 40).map(x => `<li>SKU ${esc(x.sku)} · ${esc(x.c.name)} · ${esc(x.title.length > 60 ? x.title.slice(0, 58) + "…" : x.title)}</li>`).join("")}</ul></div>` : ""}
    ${other ? `<div class="muted">${other} other card${other === 1 ? "" : "s"} got a new auction #, end date or link.</div>` : ""}
    ${toArchive.length ? `<div class="muted">Archived ${plural(toArchive.length)} paid out more than a month ago (hidden from customers, still under Archived).</div>` : ""}
    ${autoLine(auto)}
    ${notOnSite.length ? `<div class="muted">${notOnSite.length} listing${notOnSite.length === 1 ? "" : "s"} on Fanatics didn’t match a card on the site (for example Wheelhouse’s own cards). Use “Grab Fanatics links” and the import if you want to add them.</div>` : ""}
    <div class="row">${ob.length ? `<button class="btn" type="button" id="sync-ob">Review and send ${ob.length} email${ob.length === 1 ? "" : "s"}</button>` : '<span class="muted">No customer emails to send.</span>'}<button class="btn ghost" type="button" id="sync-close">Close</button></div>`);
  $("#sync-ob", syncBox.body)?.addEventListener("click", () => { syncBox.close(); openOutbox(); });
  $("#sync-close", syncBox.body)?.addEventListener("click", () => syncBox.close());
  render();
}

// "Your card sold" summary: one email per customer covering every card that sold since their last notice.
function soldEmail(c, ls) {
  const money = n => "$" + (+n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); // exact cents in this email
  const first = (c.name || "").split(/\s+/)[0] || "there", n = ls.length;
  const rows = ls.map(l => ({ l, get: cardPayout(l, c) ?? 0 }));
  const total = rows.reduce((t, r) => t + r.get, 0);
  const months = [...new Set(ls.map(l => monthKey(l.soldDate)).filter(Boolean))].sort();
  const nextLabel = k => { const [y, m] = k.split("-").map(Number); return monthLabel(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}`); };
  const when = months.length === 1 ? `in your ${monthLabel(months[0])} payout, around the 5th of ${nextLabel(months[0])}` : "in your monthly payout, around the 5th of the month after each sale";
  const plats = [...new Set(ls.map(l => l.plat))], notes = rateNotes(c, plats, { calc: true });
  const html = note => layout({ greet: `Good news, ${first}!`, head: n === 1 ? "Your card sold." : `${n} of your cards sold.`, big: money(total), sub: "your share", note,
    body: stmtTable(rows.map(({ l, get }) => ({ title: l.title, sku: l.sku, sold: fmtDay(String(l.soldDate || "").slice(0, 10)).replace(/, \d{4}$/, ""), sale: money(l.price), amt: money(get) })), money(total))
      + box("When you’ll be paid", `${esc(when)}, subject to bidder payment.`) + btn("See your cards", SITE) + small("wheelhousecards.github.io/consignment"),
    notesTitle: "How this was calculated:", notes, foot: [questions()] });
  const body = [`Hi ${first},`, "", n === 1 ? "Good news: your card sold." : `Good news: ${n} of your cards sold.`, "",
    ...rows.map(({ l, get }) => `- SKU ${l.sku} · ${l.title}: sold ${fmtDay(String(l.soldDate || "").slice(0, 10))} for ${money(l.price)} · you get ${money(get)}`), "",
    `Your share: ${money(total)}`, `You’ll be paid ${when}, subject to bidder payment.`, "", `See all your cards anytime at ${SITE}`,
    ...textNotes("How this was calculated:", notes), "", "Thanks,", "Wheelhouse"].join("\n");
  return { subject: n === 1 ? `Your card sold: ${money(total)} for you` : `${n} of your cards sold: ${money(total)} for you`, html, body };
}

// Everything that's due to go out, worked out live from the data (like the bell). Sending one marks it done.
function outboxItems() {
  if (!syncDataReady()) return [];
  const out = [], mailable = c => c && c.email && !isHouse(c) && c.notify !== false;
  const byCust = (ls) => { const m = new Map(); ls.forEach(l => { const a = m.get(l.cust) || m.set(l.cust, []).get(l.cust); a.push(l); }); return m; };
  // Sold summaries
  const soldNew = S.active.filter(l => ["sold", "pending"].includes(l.status) && !isDropoff(l) && !l.soldNoticeAt && String(l.soldDate || "").slice(0, 10) >= SYNC_START && l.price > 0);
  byCust(soldNew).forEach((ls, cid) => { const c = custById(cid); if (!mailable(c)) return; ls.sort((a, b) => (a.soldDate || "").localeCompare(b.soldDate || ""));
    out.push({ key: "sold:" + cid, kind: "Sold", c, what: `${plural(ls.length)} sold`, m: soldEmail(c, ls), onSent: () => commit(ls.map(l => upd(l.id, { soldNoticeAt: now() }))) }); });
  // Price requests and reminders (first reminder after 3 days, then weekly)
  const waiting = S.active.filter(l => l.status === "awaitprice" && l.askPrice == null);
  byCust(waiting).forEach((ls, cid) => { const c = custById(cid); if (!mailable(c)) return; ls.sort((a, b) => (a.sku || "").localeCompare(b.sku || ""));
    const fresh = ls.filter(l => !l.askReqAt), asked = ls.filter(l => l.askReqAt);
    const last = asked.map(l => l.askRemAt || l.askReqAt).sort().pop(), dueRem = asked.length && daysSince(last) >= (asked.some(l => l.askRemAt) ? 7 : 3);
    if (fresh.length) out.push({ key: "ask:" + cid, kind: "Price request", c, what: `asking price for ${plural(ls.length)}`, m: priceRequestEmail(c, ls), onSent: () => commit(ls.map(l => upd(l.id, l.askReqAt ? { askRemAt: now() } : { askReqAt: now() }))) });
    else if (dueRem) out.push({ key: "rem:" + cid, kind: "Price reminder", c, what: `reminder for ${plural(ls.length)}`, m: priceRequestEmail(c, ls), onSent: () => commit(ls.map(l => upd(l.id, { askRemAt: now() }))) });
  });
  // Fanatics cards that went live since these notices started (auction and Buy It Now), one email per customer
  const fanLive = S.active.filter(l => l.plat === "fan" && !isDropoff(l) && l.status === "live" && l.url && !l.listedNoticeAt && String(l.liveAt || "").slice(0, 10) >= FAN_LISTED_START);
  byCust(fanLive).forEach((ls, cid) => { const c = custById(cid); if (!mailable(c)) return; ls.sort((a, b) => (a.sku || "").localeCompare(b.sku || ""));
    out.push({ key: "fanlisted:" + cid, kind: "Cards listed", c, what: `${plural(ls.length)} live on Fanatics`, m: fanListedEmail(c, ls), onSent: () => commit(ls.map(l => upd(l.id, { listedNoticeAt: now() }))) }); });
  // Fanatics Buy It Now still unsold after 30 days (then again every 30 days)
  const stale = S.active.filter(l => l.plat === "fan" && !isDropoff(l) && l.status === "live" && l.format === "bin" && l.url && l.price > 0
    && daysSince(l.liveAt || l.listedNoticeAt || l.added) >= BIN_STALE_DAYS && (!l.staleRemAt || daysSince(l.staleRemAt) >= BIN_STALE_DAYS));
  byCust(stale).forEach((ls, cid) => { const c = custById(cid); if (!mailable(c)) return; ls.sort((a, b) => (a.sku || "").localeCompare(b.sku || ""));
    out.push({ key: "stale:" + cid, kind: "Lower price?", c, what: `${plural(ls.length)} unsold Buy It Now`, m: binStaleEmail(c, ls), onSent: () => commit(ls.map(l => upd(l.id, { staleRemAt: now() }))) }); });
  // PC drop-offs whose cards now have eBay links
  listedItems().filter(x => x.ready).forEach(({ l, c, fresh }) => out.push({ key: "listed:" + l.id, kind: "Cards listed", c, what: `${plural(fresh.length)} on eBay · SKU ${l.sku}`, m: listedEmail(c, l, fresh),
    onSent: () => { const ids = new Set(fresh.map(x => x.pcsId)); return commit([upd(l.id, { items: (l.items || []).map(x => ids.has(x.pcsId) ? { ...x, listedNoticeAt: now() } : x) })]); } }));
  // Receipts for batches and drop-offs logged since the sync started
  S.batches.filter(b => !b.receiptAt && b.cust && String(b.recv || "") >= SYNC_START).forEach(b => { const c = custById(b.cust); if (!mailable(c)) return;
    const r = receiptEmail(b); out.push({ key: "rcpt:" + b.id, kind: "Receipt", c, what: `batch ${b.id}`, m: r.m, onSent: r.onSent }); });
  S.active.filter(l => isDropoff(l) && !l.receiptAt && !l.batch && String(l.dropDate || l.added || "").slice(0, 10) >= SYNC_START).forEach(l => { const c = custById(l.cust); if (!mailable(c)) return;
    const r = receiptEmail(null, { lot: l }); out.push({ key: "rcpt:" + l.id, kind: "Receipt", c, what: `drop-off SKU ${l.sku}`, m: r.m, onSent: r.onSent }); });
  return out;
}
// Test mode (on until you switch it off): Send all goes to consignment@ only, labeled with the customer it was for,
// and the emails stay in the list so the real ones can go out later.
const testMode = () => S.settings?.liveEmails !== true;
async function sendEmail(c, m) {
  const t = testMode();
  const r = await fetch("https://api.emailjs.com/api/v1.0/email/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    service_id: emailSend.serviceId, template_id: emailSend.templateId, user_id: emailSend.publicKey,
    template_params: t ? { to_email: contact.email, to_name: "Wheelhouse Consignment", subject: `[TEST, for ${c.name} <${c.email}>] ${m.subject}`, message: m.body, html: m.html(""), reply_to: contact.email, bcc: "" }
      : { to_email: c.email, to_name: c.name, subject: m.subject, message: m.body, html: m.html(""), reply_to: contact.email, bcc: contact.email } }) });
  if (!r.ok) throw new Error(await r.text());
}
// "Cards listed" and "Sold" emails go out on their own at the end of each Fanatics / PC sync, once Test mode is off.
// Everything else (receipts, price requests, reminders, payouts) still waits in Emails to send for approval.
const AUTO_KINDS = new Set(["Cards listed", "Sold"]);
async function autoSendNotices() {
  if (testMode() || !canSend()) return { sent: 0, failed: 0, off: true };
  await new Promise(r => setTimeout(r, 1500)); // let the sync's own changes land first
  let sent = 0, failed = 0;
  for (const it of outboxItems().filter(i => AUTO_KINDS.has(i.kind))) {
    try { await sendEmail(it.c, it.m); sent++; try { await it.onSent(); } catch (e) { console.error(e); } } catch (e) { console.error(e); failed++; }
  }
  return { sent, failed, off: false };
}
const autoLine = a => a.off ? "" : a.sent || a.failed ? `<div class="muted">${a.sent ? `Sent ${a.sent} “cards listed” / “sold” email${a.sent === 1 ? "" : "s"} to customers automatically.` : ""}${a.failed ? ` ${a.failed} didn’t go through and are waiting in Emails to send.` : ""}</div>` : "";
const obBox = createModal(), obSkip = new Set();
let confirmLive = false;
function openOutbox() {
  const items = outboxItems();
  obBox.open(`<div style="display:grid;gap:12px">
    <h2>Emails to send</h2>
    <label class="itype" style="padding:8px 10px;${testMode() ? "background:var(--gold-soft);" : ""}"><input type="checkbox" id="ob-test"${testMode() ? " checked" : ""}><span><b>Test mode</b><small>${testMode() ? `On: Send all goes only to ${esc(contact.email)}, labeled with who it was for. Customers get nothing, and the emails stay here for when you go live.` : "Off: Send all emails the customers."}</small></span></label>
    ${items.length ? `<p class="muted" style="margin:0;font-size:13px">Untick any you don’t want to send now (they stay here), or click “Don’t send this one” to remove it for good. Click a subject to preview it.${testMode() ? "" : ` Each goes to the customer with a copy to ${esc(contact.email)}.`}</p>
    <ul class="ob-list" style="list-style:none;margin:0;padding:0;display:grid;gap:8px">${items.map(it => `<li data-k="${esc(it.key)}" style="border:1px solid #e3e6ea;border-radius:8px;padding:8px 10px;display:grid;gap:4px">
      <label style="display:flex;gap:8px;align-items:flex-start"><input type="checkbox" data-ob="${esc(it.key)}"${obSkip.has(it.key) ? "" : " checked"}><span><b>${esc(it.kind)}</b> · ${esc(it.c.name)} <span class="code">${esc(it.c.code || "")}</span> · ${esc(it.what)}<br><button class="linkbtn" type="button" data-obprev="${esc(it.key)}">${esc(it.m.subject)}</button></span></label>
      <div><button class="linkbtn" type="button" data-obdrop="${esc(it.key)}" style="font-size:12px;color:var(--muted)">Don’t send this one</button></div>
      <iframe hidden data-obframe="${esc(it.key)}" title="Preview" style="width:100%;height:420px;border:1px solid #ccc;border-radius:6px;background:#e9ebee"></iframe></li>`).join("")}</ul>
    <div class="row">${canSend() ? `<button class="btn" type="button" id="ob-send">${testMode() ? "Send test to consignment@" : "Send all"} (${items.filter(i => !obSkip.has(i.key)).length})</button>` : '<span class="need">Sending from the app isn’t set up.</span>'}<button class="btn ghost" type="button" id="ob-close">Close</button><span class="detect" id="ob-msg" role="status"></span></div>`
    : `<p class="muted">Nothing to send right now. Sold notices, price requests, reminders and receipts show up here after a Fanatics sync or when you log a drop-off.</p><div class="row"><button class="btn ghost" type="button" id="ob-close">Close</button></div>`}
  </div>`);
  const body = obBox.body, find = k => items.find(i => i.key === k);
  $("#ob-test", body).addEventListener("change", async e => {
    const live = !e.target.checked;
    if (live && !confirmLive) { confirmLive = true; e.target.checked = true; $("#ob-msg", body) && ($("#ob-msg", body).textContent = ""); e.target.closest("label").querySelector("small").textContent = "Untick again to confirm: from then on, Send all emails customers for real."; return; }
    confirmLive = false;
    try { await setDoc(doc(db, "meta", "settings"), { ...(S.settings || {}), liveEmails: live, liveEmailsBy: me, liveEmailsAt: now() }); S.settings = { ...(S.settings || {}), liveEmails: live }; } catch (err) { console.error(err); }
    openOutbox();
  });
  $("#ob-close", body).addEventListener("click", () => obBox.close());
  body.addEventListener("change", e => { const k = e.target.dataset.ob; if (!k) return; e.target.checked ? obSkip.delete(k) : obSkip.add(k); const b = $("#ob-send", body); if (b) b.textContent = `${testMode() ? "Send test to consignment@" : "Send all"} (${items.filter(i => !obSkip.has(i.key)).length})`; });
  // Don't send: mark it handled without emailing, so it leaves the list for good (asks once to confirm).
  body.addEventListener("click", async e => {
    const k = e.target.dataset.obdrop; if (!k) return;
    const it = find(k); if (!it) return;
    if (e.target.dataset.armed !== "1") { e.target.dataset.armed = "1"; e.target.textContent = "Click again to remove it without sending"; e.target.style.color = "var(--fan)"; return; }
    e.target.disabled = true;
    try { await it.onSent(); obSkip.add(k); body.querySelector(`li[data-k="${CSS.escape(k)}"]`)?.remove(); const m = $("#ob-msg", body); if (m) m.textContent = `Removed the ${it.kind.toLowerCase()} email for ${it.c.name}. It won’t be sent.`; const left = outboxItems(), b = $("#ob-send", body); if (b) b.textContent = `${testMode() ? "Send test to consignment@" : "Send all"} (${left.filter(i => !obSkip.has(i.key)).length})`; render(); }
    catch (err) { console.error(err); e.target.disabled = false; e.target.textContent = "Couldn’t remove it. Try again."; }
  });
  body.addEventListener("click", e => { const k = e.target.dataset.obprev; if (!k) return; const f = body.querySelector(`[data-obframe="${CSS.escape(k)}"]`); if (!f) return; if (f.hidden) f.srcdoc = find(k).m.html(""); f.hidden = !f.hidden; });
  $("#ob-send", body)?.addEventListener("click", async e => {
    const go = items.filter(i => !obSkip.has(i.key)); if (!go.length) return;
    e.target.disabled = true; let sent = 0; const failed = [];
    for (const it of go) {
      $("#ob-msg", body).textContent = `Sending ${sent + failed.length + 1} of ${go.length}…`;
      try { await sendEmail(it.c, it.m); sent++; if (!testMode()) { try { await it.onSent(); } catch (err) { console.error(err); } body.querySelector(`li[data-k="${CSS.escape(it.key)}"]`)?.remove(); } }
      catch (err) { console.error(err); failed.push(it); }
    }
    $("#ob-msg", body).textContent = (testMode() ? `Test mode: sent ${sent} email${sent === 1 ? "" : "s"} to ${contact.email} only. Nothing went to customers, and they’re still listed here.` : `Sent ${sent} email${sent === 1 ? "" : "s"}.`) + (failed.length ? ` ${failed.length} didn’t go through (still listed). If EmailJS says you’re over your monthly limit, the rest can go next month or on a paid plan.` : "");
    e.target.disabled = false;
    if (!testMode()) { e.target.textContent = `Send all (${failed.length})`; if (!failed.length) e.target.hidden = true; }
    render();
  });
}
function renderSync() {
  const n = outboxItems().length, el = $("#ob-n");
  if (el) el.textContent = n ? `(${n})` : "";
  const pl = $("#pcsync-last"); if (pl) pl.textContent = S.lastPcSync ? `last run ${new Date(S.lastPcSync.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "not run yet";
  const ls = $("#sync-last"); if (ls) ls.textContent = S.lastSync ? `Last run ${new Date(S.lastSync.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "Not run yet";
}
$("#ob-open")?.addEventListener("click", openOutbox);
// Runs inside Fanatics Collect (from the Fanatics sync bookmark, or the morning check). Self-contained: no // comments inside,
// because the bookmark squashes it onto one line.
async function fanGrab(cfg) {
  const SITE = cfg.SITE, PAGE = cfg.PAGE + "#sync", FC = "https://www.fanaticscollect.com";
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  if (!/(^|\.)fanaticscollect\.com$/.test(location.hostname)) { alert("Open fanaticscollect.com (signed in) first, then click Fanatics sync."); return; }
  const AM = location.hash.match(/whauto=([^&]+)/); let A = null; try { A = AM ? JSON.parse(decodeURIComponent(AM[1])) : null; } catch (x) {}
  const here = [...new Set([...document.querySelectorAll('a[href*="/weekly/"],a[href*="/premier/"],a[href*="/fixed/"],a[href*="/buy-now/"]')].map(a => FC + new URL(a.href).pathname))];
  const w = A ? null : window.open(PAGE, "whsync");
  if (!A && !w) { alert("Your browser blocked the Wheelhouse tab. Allow pop-ups for fanaticscollect.com and click Fanatics sync again."); return; }
  /* On the Collection page: read every vault item (all pages), its live listing, and its consignor folder (e.g. Consignor: FD-01). */
  const owner = {};
  if (/^\/collection\/?$/.test(location.pathname)) {
    const items = new Map();
    for (let k = 0; k < 40 && !document.querySelector("tbody tr"); k++) await sleep(250);
    const readRows = () => document.querySelectorAll("tbody tr").forEach(r => { const a = r.querySelector('a[href*="/collection/i/"]'); if (a) items.set(new URL(a.href).pathname, (r.innerText.match(/Consignor: ?([A-Z]{2,3}-\d{2,3})/) || [])[1] || ""); });
    readRows();
    for (let p = 0; p < 40; p++) {
      const pg = [...document.querySelectorAll("button")].filter(b => !b.innerText.trim() && / of \d+/.test(b.closest("div")?.parentElement?.innerText || ""));
      const nx = pg[pg.length - 1]; if (!nx || nx.disabled) break;
      const first = document.querySelector("tbody tr")?.innerText; nx.click();
      for (let k = 0; k < 40 && document.querySelector("tbody tr")?.innerText === first; k++) await sleep(200);
      await sleep(300); readRows();
    }
    let n = 0;
    for (const [path, code] of items) {
      try {
        const u = (await (await fetch(path, { credentials: "include" })).text()).replace(/\\"/g, '"');
        const al = u.match(/"activeListing":\{"__typename":"CollectListing","id":"([^"]+)","listingType":"([A-Z_]+)"[^}]*?"slug":"([^"]+)"/);
        const bo = u.match(/"activeBackOfficeListing":\{"__typename":"CollectListing","id":"([^"]+)","listingType":"([A-Z_]+)"[^}]*?"slug":"([^"]+)"/);
        const url = al ? FC + "/" + (al[2] === "WEEKLY" ? "weekly" : al[2] === "PREMIER" ? "premier" : "buy-now") + "/" + al[1] + "/" + al[3] : bo ? FC + "/buy-now/" + bo[1] + "/" + bo[3] : "";
        if (url) { here.push(url); if (code) owner[url] = code; }
      } catch (x) {}
      n++; document.title = "Reading your collection " + n + " of " + items.size;
    }
  }
  const grab = async l => {
    try {
      const u = (await (await fetch(location.origin + new URL(l).pathname, { credentials: "include" })).text()).replace(/\\"/g, '"'), g = re => (u.match(re) || [])[1] || "";
      const e = g(/"auctionEndsAt":"([^"]+)"/), st = g(/"status":"((?:BO_)?STATUS_[A-Z_]+)"/), sold = /SOLD/.test(st) && !/UNSOLD/.test(st);
      const cents = re => { const v = g(re); return v ? (+v / 100).toFixed(2) : ""; }, sd = g(/"collectSales":\[\{[^\]]*?"soldDate":"([^"]+)"/);
      const day = x => x ? new Date(x).toLocaleDateString("en-CA", { timeZone: "America/New_York" }) : "", bin = /\/buy-now\//.test(l);
      return [(g(/<title>([^<]+)/).replace(/ on Fanatics Collect.*$/, "").replace(/ [|].*$/, "").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")),
        g(/"name":"Grade","value":"([^"]+)"/), g(/"name":"Certification number","value":"([^"]+)"/) || g(/"certNumber":"([^"]+)"/), l, g(/"shortName":"([A-Z]+\d+)"/), g(/"lotString":"[A-Z]+\d+ Lot: (\d+)"/), day(e),
        sold ? (bin ? cents(/"collectSales":\[\{[^\]]*?"soldFor":\{"__typename":"Money","amountInCents":(\d+)/) : cents(/"currentBid":\{"__typename":"Money","amountInCents":(\d+)/)) : bin ? g(/"offers":\{[^}]*?"price":"?([\d.]+)/) : "",
        sold ? "Sold" : /UNSOLD|PASSED|NOT_SOLD|EXPIRED/.test(st) ? "Unsold" : "Live", sold ? day(sd || e) : "", owner[l] || ""];
    } catch (x) { return ["", "", "", l, "", "", "", "", "", "", owner[l] || ""]; }
  };
  if (A) {
    const urls = [...new Set([...here, ...(A.urls || []).map(x => FC + new URL(x).pathname)])], rows = []; let n = 0;
    for (const l of urls) { rows.push(await grab(l)); n++; document.title = "Wheelhouse check " + n + " of " + urls.length; }
    location.href = A.back + "#whrows=" + encodeURIComponent(JSON.stringify({ n: A.n, rows })); return;
  }
  let started = false;
  window.addEventListener("message", async ev => {
    if (ev.origin !== SITE || !ev.data || ev.data.t !== "wh-urls" || started) return; started = true;
    const urls = [...new Set([...here, ...ev.data.urls.map(x => FC + new URL(x).pathname)])], rows = []; let n = 0;
    for (const l of urls) { rows.push(await grab(l)); n++; document.title = "Fanatics sync " + n + " of " + urls.length; if (n % 5 === 0) w.postMessage({ t: "wh-progress", n, of: urls.length }, SITE); }
    w.postMessage({ t: "wh-rows", rows }, SITE); document.title = "Fanatics sync sent " + rows.length + " cards to Wheelhouse";
  });
  let tries = 0; const ping = setInterval(() => { if (started || ++tries > 300) { clearInterval(ping); return; } try { w.postMessage({ t: "wh-hello" }, SITE); } catch (x) {} }, 1000);
}
(() => {
  const SITE = location.origin, PAGE = location.pathname.includes("/consignment/") ? location.pathname.replace(/index\.html$/, "") : location.pathname;
  const code = `(${fanGrab.toString()})(${JSON.stringify({ SITE, PAGE: SITE + PAGE })})`;
  const el = $("#sync-bm"); if (!el) return;
  el.href = "javascript:" + encodeURIComponent(code.replace(/\n/g, ""));
  el.addEventListener("click", e => { e.preventDefault(); $("#sync-bm-msg").textContent = "Drag this button onto your bookmarks bar, then click the bookmark while you’re on fanaticscollect.com."; });
  $("#sync-bm-copy")?.addEventListener("click", async () => { try { await navigator.clipboard.writeText(el.href); $("#sync-bm-msg").textContent = "Copied. Right-click your bookmarks bar → Add page, name it “Fanatics sync”, and paste into the URL box."; } catch (err) { $("#sync-bm-msg").textContent = "Your browser blocked copying. Drag the button instead."; } });
})();


/* ---------- Tabbed layout: Today tab, tab bar, read-only card rows ---------- */
function ledgerRowRO(l, c, on, custSel) {
  const price = l.price != null && l.price !== "" ? money(+l.price) : '<span class="muted">—</span>';
  const ask = l.status === "awaitprice" ? `<div class="cert ${l.askPrice != null ? "ask-in" : ""}">${l.askPrice != null ? `Customer asked ${money(l.askPrice)}${askMinText(l)}` : "Waiting on customer’s price"}</div>` : "";
  const auc = l.plat === "fan" && l.format !== "bin" && l.period ? esc(l.period) + (l.ends ? `<div class="cert">ends ${fmtDay(String(l.ends).slice(0, 10))}</div>` : "") : '<span class="muted">—</span>';
  return `<tr data-id="${l.id}" class="ro${on ? " on" : ""}" title="Click to open and edit">
    <td><input type="checkbox" class="sel" aria-label="Select SKU ${esc(l.sku)}"${on ? " checked" : ""}></td>
    <td class="code num"><button class="linkbtn code" type="button" data-open="${l.id}" aria-label="Details for SKU ${esc(l.sku)}">${esc(l.sku)}</button>${l.batch && batchById(l.batch) ? `<div class="cert">${esc(l.batch)}</div>` : ""}</td>
    <td>${c ? `<span class="code">${esc(c.code)}</span> <button class="linkbtn" type="button" data-cust="${c.id}">${esc(c.name)}</button>` : `<select data-f="cust" aria-label="Assign a consignor to SKU ${esc(l.sku)}" style="border-color:var(--paid)"><option value="">Needs consignor…</option>${custSel}</select>`}</td>
    <td><span class="chip ${l.plat}">${l.plat === "fan" ? "Fanatics" : l.plat === "pcs" ? "PCS / eBay" : esc(PLAT[l.plat] || l.plat || "")}</span></td>
    <td class="title">${l.photo ? `<img src="${l.photo.thumb}" alt="" style="width:28px;height:28px;object-fit:cover;border-radius:4px;vertical-align:middle;margin-right:6px">` : ""}${esc(l.title)}${isLot(l) ? `<div class="cert">${esc(lotLine(l))}</div>` : ""}</td>
    <td>${gradeHtml(l, true)}</td>
    <td>${isDropoff(l) ? "Auction" : l.format === "bin" ? "Buy It Now" : "Auction"}</td>
    <td class="num">${price}${ask}${l.soldDate && ["sold", "pending", "paid", "archived"].includes(l.status) ? `<div class="cert">sold ${fmtDay(String(l.soldDate).slice(0, 10))}</div>` : ""}</td>
    <td class="num">${auc}</td>
    <td><span class="st ${l.status}">${STAT[l.status] || l.status}</span>${l.status === "archived" ? '<div class="cert">Hidden from customer</div>' : ""}</td>
    <td>${l.url ? `<a href="${esc(l.url)}" target="_blank" rel="noopener">Open</a>` : '<span class="muted">No link</span>'}</td></tr>`;
}
function renderToday() {
  const all = bellItems(), n = all.reduce((t, x) => t + x.n, 0);
  const items = all.filter(it => !/sent an asking price/.test(it.title)); // shown in full in the alert just above
  const tn = $("#tab-today-n"); if (tn) { tn.hidden = !n; tn.textContent = n > 99 ? "99+" : n; }
  const cc = $("#c-count"); if (cc) cc.textContent = `${S.customers.filter(c => !isHouse(c)).length} consignors`;
  const td = $("#t-date"); if (td) td.textContent = new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  const mk = new Date().toISOString().slice(0, 7), M = lastMonthKey();
  const live = S.active.filter(l => l.status === "live" && !isHouse(custById(l.cust))).length;
  const cur = S.active.filter(l => l.status === "curating" && !isHouse(custById(l.cust))).length;
  const soldM = S.all.filter(l => ["sold", "pending", "paid", "archived"].includes(l.status) && String(l.soldDate || "").startsWith(mk) && !isHouse(custById(l.cust)) && !isDropoff(l));
  const due = S.customers.filter(c => !isHouse(c)).reduce((t, c) => t + owedFor(c, S.active, { through: monthEnd(M) }).amount, 0);
  const st = $("#t-stats");
  if (st) st.innerHTML = [["Live", live.toLocaleString(), "cards listed"], ["Being curated", cur.toLocaleString(), "waiting on a listing"], [`Sold in ${monthLabel(mk)}`, soldM.length.toLocaleString(), money(soldM.reduce((t, l) => t + (+l.price || 0), 0)) + " in sales"], [`${monthLabel(M)} payouts`, money(due), "due around the 5th"]]
    .map(([k, v, sub]) => `<div class="t-stat"><div class="muted">${esc(k)}</div><b>${esc(v)}</b><div class="muted" style="font-size:12px">${esc(sub)}</div></div>`).join("");
  const box = $("#todo"); if (!box || box.contains(document.activeElement)) return;
  box.innerHTML = items.length ? items.map(it => `<div class="todo-item${it.n ? "" : " quiet"}">
      <div><div class="bell-t">${esc(it.title)}</div>${it.sub ? `<div class="muted" style="font-size:12px">${esc(it.sub)}</div>` : ""}
      ${it.list ? `<ul>${it.list.map(x => `<li>${x.id ? `<button class="linkbtn" type="button" data-open="${x.id}">${esc(x.text)}</button>` : esc(x.text)}</li>`).join("")}${it.more > 0 ? `<li class="muted">and ${it.more} more</li>` : ""}</ul>` : ""}</div>
      ${it.go ? `<button class="btn ${it.n ? "" : "ghost "}sm" type="button" data-bell-go="${it.go}">${esc(it.goText)}</button>` : ""}</div>`).join("")
    : '<div class="muted" style="padding:6px 0">All caught up. Nothing needs you right now.</div>';
}
if (TABS) {
  $("#apptabs").addEventListener("click", e => { const b = e.target.closest("[data-tab]"); if (b) setTab(b.dataset.tab); });
  let t0 = "today"; try { t0 = localStorage.getItem("wh-staff-tab") || "today"; } catch (e) {}
  setTab(t0, true);
  $("#todo").addEventListener("click", e => {
    const go = e.target.dataset.bellGo; if (!go) return;
    if (go === "sync" && /Emails to send/.test(e.target.textContent)) { openOutbox(); return; }
    reveal($("#" + go), { behavior: "smooth", block: "start" });
  });
  // Click anywhere on a card row (not on a control) to open it.
  $("#tbody").addEventListener("click", e => {
    if (e.target.closest("input,select,button,a,label")) return;
    const tr = e.target.closest("tr[data-id]"); if (tr) openDetail(tr.dataset.id);
  });
  // Edit a consignor: open the folded form.
  $("#custList").addEventListener("click", e => { if (e.target.closest("[data-edit]")) { $("#c-add").open = true; } }, true);
}

/* ---------- PC sync ----------
   The "PC sync" bookmark runs on app.pcsportscards.com/consignment in your own signed-in browser. It clicks their
   Export All, catches the spreadsheet before it downloads, opens this page (#pcsync) and hands the file over.
   This page imports it exactly like "PC Sportscards export" (newest 1,000 rows, already-paid cutoff = 1st of
   the month), logged under Recent imports so it can be undone. If none of the cards are on the site (for example a
   personal PC account), nothing is imported. */
const PC_ORIGIN = /^https:\/\/app\.pcsportscards\.com$/;
let pcSrc = null, pcReady = false;
function pcSay(html) { syncSay(html); }
function pcReadyCheck() {
  if (!pcSrc || pcReady || !syncDataReady()) return;
  pcReady = true;
  try { pcSrc.w.postMessage({ t: "wh-pc-ready" }, pcSrc.o); } catch (e) { console.error(e); }
  pcSay(`<h2>PC sync</h2><p>Getting the export from PC Sportscards…</p>`);
}
setInterval(pcReadyCheck, 1000);
window.addEventListener("message", e => {
  const d = e.data;
  if (!PC_ORIGIN.test(e.origin) || !d || typeof d !== "object" || (window.opener && e.source !== window.opener)) return;
  if (d.t === "wh-pc-hello") { pcSrc = { w: e.source, o: e.origin }; pcReadyCheck(); }
  else if (d.t === "wh-pc-rows" && Array.isArray(d.rows)) runPcSync(null, String(d.name || "PC export"), { rows: d.rows, links: d.links }).catch(err => { console.error(err); pcSay(`<h2>PC sync</h2><p class="need">Something went wrong reading the PC Sportscards export. Nothing after the error was saved. Try again, or upload the export on the Intake tab.</p>`); });
  else if (d.t === "wh-pc-file" && d.buf && typeof d.buf.byteLength === "number") runPcSync(d.buf, String(d.name || "PC export")).catch(err => { console.error(err); pcSay(`<h2>PC sync</h2><p class="need">Something went wrong reading the PC Sportscards export. Nothing after the error was saved. Try the bookmark again, or upload the export on the Intake tab.</p>`); });
  else if (d.t === "wh-pc-error") pcSay(`<h2>PC sync</h2><p class="need">${esc(String(d.msg || "The PC Sportscards page didn’t give us its export."))}</p>`);
});
if (location.hash === "#pcsync") { try { history.replaceState(null, "", location.pathname); } catch (err) {} }
async function runPcSync(buf, name, given = null) {
  await loadHistory();
  let all;
  if (given) all = given.rows.slice(0, 3000).map(r => (Array.isArray(r) ? r : []).map(v => cellStr(v)));
  else { if (!window.XLSX) throw new Error("no xlsx"); const wb = XLSX.read(new Uint8Array(buf), { type: "array", cellDates: true }); all = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: "" }).map(r => r.map(cellStr)); }
  const hi = all.findIndex(r => r.filter(Boolean).length >= 2); if (hi < 0) throw new Error("empty");
  const headers = all[hi].map((h, i) => h || `Column ${i + 1}`), rows = all.slice(hi + 1).filter(r => r.some(Boolean));
  const map = guessMap(headers, "pcs");
  if (!(map.pcsId >= 0) || !(map.status >= 0)) { pcSay(`<h2>PC sync</h2><p class="need">That file doesn’t look like PC Sportscards’ “My Consignments” export (no Card # or Status column). Nothing was imported.</p>`); return; }
  // Safety: the export must include cards we already know (in a drop-off, the sorting list, or a PC SKU).
  const known = new Set([...S.all.filter(isDropoff).flatMap(l => (l.items || []).map(x => String(x.pcsId))), ...(S.pool || []).map(x => String(x.pcsId)), ...S.all.filter(l => l.pcsId).map(l => String(l.pcsId))]);
  const hits = rows.filter(r => known.has(String(r[map.pcsId]).trim())).length;
  if (known.size && !hits) { pcSay(`<h2>PC sync</h2><p class="need">None of the ${rows.length.toLocaleString()} cards in this export are on the site, so nothing was imported. Are you signed into the Wheelhouse business account on PC Sportscards? Switch accounts and click PC sync again.</p><div class="row"><button class="btn ghost" type="button" id="sync-close">Close</button></div>`); $("#sync-close", syncBox.body)?.addEventListener("click", () => syncBox.close()); return; }
  // Run the normal PC import with the sync's settings, then put the import panel back the way it was.
  const saved = imp, radio = document.querySelector('input[name="itype"]:checked'), rec = $("#i-recent"), cut = $("#i-cutoff"), rv = rec.value, cv = cut.value;
  imp = { file: `PC sync ${today()}`, headers, rows, map };
  $("#it-pcs").checked = true; rec.value = "1000"; cut.value = firstOfMonth();
  let r, plan;
  try { plan = planPcs(); r = await runPcsImport(); } finally { imp = saved; if (radio) radio.checked = true; rec.value = rv; cut.value = cv; renderImport(); }
  const lk = given?.links ? await applyPcLinks(given.links) : { n: 0 };
  const n = a => plan.filter(p => p.act === a).length;
  const st = k => plan.filter(p => p.act === "item" && p.patch?.status === k).length;
  const summary = { at: now(), by: me, rows: rows.length, added: r.added, items: r.items, lots: r.lots, sold: st("sold") + st("awaiting"), paid: st("paid"), unsold: st("unsold"), links: lk.n };
  try { await setDoc(doc(db, "meta", "pcsync"), summary); } catch (e) { console.error(e); }
  const auto = await autoSendNotices();
  pcSay(`<h2>PC sync done</h2>
    <p>Read the newest ${Math.min(1000, rows.length).toLocaleString()} of ${rows.length.toLocaleString()} rows from PC Sportscards.</p>
    <ul class="ask-list">
      <li><b>${r.items}</b> card${r.items === 1 ? "" : "s"} updated in ${r.lots} drop-off${r.lots === 1 ? "" : "s"}${summary.sold || summary.paid || summary.unsold ? ` (${[summary.sold && `${summary.sold} sold`, summary.paid && `${summary.paid} paid by PC`, summary.unsold && `${summary.unsold} unsold`].filter(Boolean).join(", ")})` : ""}</li>
      <li><b>${r.added}</b> new card${r.added === 1 ? "" : "s"} added to <b>Sort PC Sportscards cards</b>${r.added ? " (on the Intake tab), ready to assign to each customer’s drop-off" : ""}</li>
      ${n("relist") ? `<li>${n("relist")} relist${n("relist") === 1 ? "" : "s"} matched to the original sale</li>` : ""}
      ${given?.links ? `<li><b>${lk.n}</b> eBay link${lk.n === 1 ? "" : "s"} added to customers’ cards${lk.pool ? ` (and ${lk.pool} to cards still to sort)` : ""}</li>` : ""}
    </ul>
    ${autoLine(auto)}
    <div class="muted" style="font-size:12px">Undo it from Recent imports on the Intake tab if anything looks wrong.</div>
    <div class="row">${r.added ? '<button class="btn" type="button" id="pc-sort">Sort the new cards</button>' : ""}<button class="btn ghost" type="button" id="sync-close">Close</button></div>`);
  $("#pc-sort", syncBox.body)?.addEventListener("click", () => { syncBox.close(); reveal($("#pcsort")); });
  $("#sync-close", syncBox.body)?.addEventListener("click", () => syncBox.close());
  render();
}
(() => {
  const SITE = location.origin, PAGE = location.pathname.includes("/consignment/") ? location.pathname.replace(/index\.html$/, "") : location.pathname;
  const code = `(${pcGrab.toString()})(${JSON.stringify({ SITE, PAGE: SITE + PAGE })})`;
  const el = $("#pcsync-bm"); if (!el) return;
  el.href = "javascript:" + encodeURIComponent(code.replace(/\n/g, ""));
  el.addEventListener("click", e => { e.preventDefault(); $("#pcsync-bm-msg").textContent = "Drag this button onto your bookmarks bar, then click the bookmark on PC Sportscards’ Consignment page."; });
  $("#pcsync-bm-copy")?.addEventListener("click", async () => { try { await navigator.clipboard.writeText(el.href); $("#pcsync-bm-msg").textContent = "Copied. Right-click your bookmarks bar → Add page, name it “PC sync”, and paste into the URL box."; } catch (err) { $("#pcsync-bm-msg").textContent = "Your browser blocked copying. Drag the button instead."; } });
})();

// Runs inside PC Sportscards' Consignment page (from the PC sync bookmark, or the morning check). Self-contained.
async function pcGrab(cfg) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  if (location.hostname !== "app.pcsportscards.com") { alert("Open app.pcsportscards.com/consignment (signed into the Wheelhouse account) first, then click PC sync."); return; }
  let A = null; try { const m = location.hash.match(/whauto=([^&]+)/); A = m ? JSON.parse(decodeURIComponent(m[1])) : null; } catch (x) {}
  for (let i = 0; i < 20 && ![...document.querySelectorAll("button")].some(b => /export all/i.test(b.innerText)); i++) await sleep(500);
  const btn = [...document.querySelectorAll("button")].find(b => /export all/i.test(b.innerText));
  if (!btn) { alert("Go to the Consignment page on PC Sportscards (the one with the Export All button), then click PC sync."); return; }
  const w = A ? null : window.open(cfg.PAGE + "#pcsync", "whpcsync");
  if (!A && !w) { alert("Your browser blocked the Wheelhouse tab. Allow pop-ups for app.pcsportscards.com and click PC sync again."); return; }
  const send = msg => { if (A) location.href = A.back + "#whpc=" + encodeURIComponent(JSON.stringify({ n: A.n, ...msg })); else w.postMessage(msg, cfg.SITE); };
  /* 1. Catch the Export All spreadsheet before it downloads. */
  const oc = URL.createObjectURL, ac = HTMLAnchorElement.prototype.click; let blob = null, name = "";
  URL.createObjectURL = function (b) { if (b instanceof Blob) blob = b; return oc.call(URL, b); };
  HTMLAnchorElement.prototype.click = function () { if (/^blob:/.test(this.href) && blob) { name = this.download || "My_Consignments_Export.xlsx"; return; } return ac.call(this); };
  document.title = "PC sync: exporting…"; btn.click();
  for (let i = 0; i < 120 && !name; i++) await sleep(500);
  URL.createObjectURL = oc; HTMLAnchorElement.prototype.click = ac;
  /* 2. Read the newest rows of the spreadsheet right here (the whole file is too big to pass along). */
  let rows = null;
  try {
    const buf = new Uint8Array(await blob.arrayBuffer()), dv = new DataView(buf.buffer);
    let e = buf.length - 22; while (e > 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    const files = {}; let p = dv.getUint32(e + 16, true);
    for (let i = 0, n = dv.getUint16(e + 10, true); i < n; i++) { const nl = dv.getUint16(p + 28, true); files[new TextDecoder().decode(buf.slice(p + 46, p + 46 + nl))] = { m: dv.getUint16(p + 10, true), size: dv.getUint32(p + 20, true), off: dv.getUint32(p + 42, true) }; p += 46 + nl + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true); }
    const read = async nm => { const f = files[nm]; if (!f) return ""; const st = f.off + 30 + dv.getUint16(f.off + 26, true) + dv.getUint16(f.off + 28, true), d = buf.slice(st, st + f.size); return f.m === 0 ? new TextDecoder().decode(d) : await new Response(new Blob([d]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text(); };
    const un = t => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    const ss = [...(await read("xl/sharedStrings.xml")).matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => un([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join("")));
    const sheetName = Object.keys(files).find(k => /^xl\/worksheets\/sheet\d*\.xml$/.test(k));
    const xml = await read(sheetName), col = r => r.replace(/\d+/g, "").split("").reduce((t, c) => t * 26 + c.charCodeAt(0) - 64, 0) - 1;
    rows = [];
    for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const r = [];
      for (const cm of rm[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const t = (cm[2].match(/t="(\w+)"/) || [])[1], body = cm[3] || "", v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1], is = (body.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1];
        r[col(cm[1])] = t === "s" ? ss[+v] : t === "inlineStr" ? un(is || "") : t === "str" ? un(v || "") : v == null ? "" : +v;
      }
      rows.push(Array.from(r, x => x ?? ""));
      if (rows.length > 1500) break;
    }
    const h = rows[0] || [];
    h.forEach((name, i) => { if (/date/i.test(String(name))) rows.slice(1).forEach(r => { if (typeof r[i] === "number" && r[i] > 20000) r[i] = new Date(Math.round((r[i] - 25569) * 864e5)).toISOString(); }); });
  } catch (err) { rows = null; }
  /* 3. The eBay link for each of the newest cards, from the table (25 a page, newest first). */
  const links = {};
  const scrape = () => document.querySelectorAll("tbody tr").forEach(tr => { const a = tr.querySelector('a[href*="/inventory/"]'), eb = tr.querySelector('a[href*="ebay.com/itm/"]'); const id = a && (a.href.match(/inventory\/(\d+)/) || [])[1]; if (id && eb) links[id] = eb.href.split("?")[0]; });
  scrape();
  for (let i = 0; i < 20; i++) {
    const nx = [...document.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Go to next page" || /go to next page/i.test(b.innerText));
    if (!nx || nx.disabled) break;
    const first = document.querySelector("tbody tr")?.innerText; nx.click();
    for (let k = 0; k < 20 && document.querySelector("tbody tr")?.innerText === first; k++) await sleep(150);
    scrape(); document.title = `PC sync: reading links, page ${i + 2}`;
  }
  /* 4. Hand it to the staff app. */
  if (!A) { let ready = false; window.addEventListener("message", ev => { if (ev.origin === cfg.SITE && ev.data && ev.data.t === "wh-pc-ready") ready = true; });
    for (let t = 0; !ready && t < 300; t++) { try { w.postMessage({ t: "wh-pc-hello" }, cfg.SITE); } catch (x) {} await sleep(1000); }
    if (!ready) { document.title = "PC sync: Wheelhouse tab didn't answer"; return; } }
  if (!rows || rows.length < 2) { send({ t: "wh-pc-error", msg: "PC Sportscards didn't produce an export we could read. Wait for their page to finish loading and try again." }); return; }
  send({ t: "wh-pc-rows", name, rows, links });
  document.title = "PC sync sent to Wheelhouse";
}

// eBay links from PC Sportscards' table: onto cards waiting to be sorted and onto customers' drop-off cards.
async function applyPcLinks(links) {
  const L = new Map(Object.entries(links || {}).filter(([k, v]) => /^\d+$/.test(k) && /^https:\/\/www\.ebay\.com\/itm\//.test(String(v))));
  if (!L.size) return { n: 0, pool: 0 };
  let pool = 0;
  const rows = (S.pool || []).map(r => { const u = L.get(String(r.pcsId)); if (u && r.url !== u) { pool++; return { ...r, url: u }; } return r; });
  if (pool) await savePool(rows);
  let n = 0; const ops = [];
  S.all.filter(l => isDropoff(l) && l.status !== "removed").forEach(l => {
    let ch = false;
    const items = (l.items || []).map(x => { const u = L.get(String(x.pcsId)); if (u && x.url !== u) { ch = true; n++; return { ...x, url: u, linkedAt: x.linkedAt || now() }; } return x; });
    if (ch) ops.push(upd(l.id, { items }));
  });
  for (let i = 0; i < ops.length; i += 400) await commit(ops.slice(i, i + 400));
  return { n, pool };
}

/* ---------- Morning check (unattended) ----------
   For the scheduled 9am run: "Start" buttons send this tab to Fanatics / PC Sportscards with a one-time code and
   the list of cards to check. The page code (same as the bookmarks) runs there and comes straight back here with
   the results in the address (#whrows / #whpc). Results are only applied if they carry the code this tab just
   made, so a link from anywhere else can't change anything. */
const AUTO_KEY = "wh-auto-code";
function autoCode(kind) { const n = `${kind}-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`; try { localStorage.setItem(AUTO_KEY, JSON.stringify({ n, at: Date.now() })); } catch (e) {} return n; }
function autoOk(n) { try { const v = JSON.parse(localStorage.getItem(AUTO_KEY) || "null"); if (v && v.n === n && Date.now() - v.at < 30 * 60e3) { localStorage.removeItem(AUTO_KEY); return true; } } catch (e) {} return false; }
const BACK = () => location.origin + (location.pathname.includes("/consignment/") ? location.pathname.replace(/index\.html$/, "") : location.pathname);
function startFanCheck() {
  const urls = [...new Set(S.active.filter(l => l.plat === "fan" && l.url && ["live", "curating", "awaitprice", "pending"].includes(l.status)).map(l => l.url.split("?")[0]))];
  location.href = "https://www.fanaticscollect.com/collection#whauto=" + encodeURIComponent(JSON.stringify({ n: autoCode("fan"), urls, back: BACK() }));
}
function startPcCheck() { location.href = "https://app.pcsportscards.com/consignment#whauto=" + encodeURIComponent(JSON.stringify({ n: autoCode("pc"), back: BACK() })); }
$("#auto-fan")?.addEventListener("click", startFanCheck);
$("#auto-pc")?.addEventListener("click", startPcCheck);
let autoIn = null;
(() => {
  const m = location.hash.match(/^#(whrows|whpc)=(.+)$/); if (!m) return;
  try { autoIn = { kind: m[1], data: JSON.parse(decodeURIComponent(m[2])) }; } catch (e) { autoIn = null; }
  try { history.replaceState(null, "", location.pathname); } catch (e) {}
})();
const autoTimer = setInterval(() => {
  if (!autoIn || !syncDataReady()) return;
  clearInterval(autoTimer);
  const { kind, data } = autoIn; autoIn = null;
  if (!data || !autoOk(data.n)) { syncSay(`<h2>Check results ignored</h2><p class="need">These results didn’t come from a check started on this page, so nothing was changed.</p>`); return; }
  if (kind === "whrows" && Array.isArray(data.rows)) runSync(data.rows.filter(Array.isArray).slice(0, 3000)).catch(err => { console.error(err); syncSay(`<h2>Fanatics check</h2><p class="need">Something went wrong applying the results.</p>`); });
  else if (kind === "whpc") {
    if (data.t === "wh-pc-error") syncSay(`<h2>PC check</h2><p class="need">${esc(String(data.msg || "PC Sportscards didn’t give us its export."))}</p>`);
    else if (Array.isArray(data.rows)) runPcSync(null, String(data.name || "PC export"), { rows: data.rows, links: data.links }).catch(err => { console.error(err); syncSay(`<h2>PC check</h2><p class="need">Something went wrong applying the results.</p>`); });
  }
}, 500);

/* ---------- "Your cards are listed" email (PC Sportscards drop-offs) ----------
   Once a drop-off's cards have their eBay links, the customer gets one email listing each card with its link.
   It's ready when every card logged for the drop-off has a link, or 3 days after the first link if some are still
   missing (PC can be slow). Cards already announced aren't announced again. */
function listedEmail(c, l, cards) {
  const first = (c.name || "").split(/\s+/)[0] || "there", n = cards.length, all = (l.items || []).filter(x => x.url).length;
  const notes = rateNotes(c, ["pcs"], { basis: l.basis });
  const html = note => layout({ greet: `Hi ${first}!`, head: `${n === 1 ? "One of your cards is" : `${n} of your cards are`} now listed on eBay.`, note,
    body: `<p style="margin:0 0 12px">These are from the cards you dropped off on ${esc(fmtDay(l.dropDate || ""))}. They sell in PC Sportscards’ eBay auctions. Click any card to watch it.</p>`
      + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:500px;margin:0 auto 14px;text-align:left;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#2b2f36">${cards.map(x => `<tr><td style="border-bottom:1px solid #eceef0;padding:7px 0"><a href="${esc(x.url)}" style="color:#111111">${esc(x.title)}</a></td><td style="border-bottom:1px solid #eceef0;padding:7px 0 7px 10px;text-align:right;white-space:nowrap"><a href="${esc(x.url)}" style="color:#1a5fd0;font-size:13px">View on eBay</a></td></tr>`).join("")}</table>`
      + (l.expected && all < l.expected ? small(`${all} of the ${l.expected} cards you dropped off are listed so far. We’ll email you when the rest are up.`) : "")
      + btn("See all your cards", SITE) + small("wheelhousecards.github.io/consignment"),
    notes, foot: [`Drop-off SKU ${esc(l.sku)}`, questions()] });
  const body = [`Hi ${first},`, "", `${n === 1 ? "One of your cards is" : `${n} of your cards are`} now listed on eBay through PC Sportscards:`, "",
    ...cards.map(x => `- ${x.title}: ${x.url}`), "", ...(l.expected && all < l.expected ? [`${all} of the ${l.expected} cards you dropped off are listed so far. We’ll email you when the rest are up.`, ""] : []),
    `See all your cards anytime at ${SITE}`, ...textNotes("Please note:", notes), "", "Thanks,", "Wheelhouse"].join("\n");
  return { subject: `${n === 1 ? "Your card is" : `${n} of your cards are`} listed on eBay`, html, body };
}
// Fanatics: "your cards are listed" (auction: link, Auction #, end date; Buy It Now: link and asking price).
function fanListedEmail(c, ls) {
  const first = (c.name || "").split(/\s+/)[0] || "there", n = ls.length;
  const auc = ls.filter(l => l.format !== "bin"), bin = ls.filter(l => l.format === "bin");
  const line = l => l.format === "bin" ? `Buy It Now · ${money(l.price)}` : `${l.period ? `Auction ${esc(l.period)}` : "Weekly auction"}${l.ends ? ` · ends ${esc(fmtDay(String(l.ends).slice(0, 10)))}` : ""}`;
  const table = list => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:500px;margin:0 auto 14px;text-align:left;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#2b2f36">${list.map(l => `<tr><td style="border-bottom:1px solid #eceef0;padding:7px 0"><a href="${esc(l.url)}" style="color:#111111">${esc(l.title)}</a><div style="font-size:12px;color:#5b616b">SKU ${esc(l.sku)} · ${line(l)}</div></td></tr>`).join("")}</table>`;
  const notes = rateNotes(c, ["fan"], { only: auc.length ? null : "bin" });
  const html = note => layout({ greet: `Hi ${first}!`, head: `${n === 1 ? "One of your cards is" : `${n} of your cards are`} now live on Fanatics Collect.`, note,
    body: `<p style="margin:0 0 12px">Click any card to see it on Fanatics Collect.</p>`
      + (auc.length && bin.length ? `<p style="margin:0 0 6px"><b>In the weekly auction</b></p>${table(auc)}<p style="margin:0 0 6px"><b>Buy It Now</b></p>${table(bin)}` : table(ls))
      + btn("See all your cards", SITE) + small("wheelhousecards.github.io/consignment"),
    notes, foot: [questions()] });
  const text = l => `- SKU ${l.sku} · ${l.title} (${l.format === "bin" ? `Buy It Now, ${money(l.price)}` : `${l.period ? `Auction ${l.period}` : "weekly auction"}${l.ends ? `, ends ${fmtDay(String(l.ends).slice(0, 10))}` : ""}`}): ${l.url}`;
  const body = [`Hi ${first},`, "", `${n === 1 ? "One of your cards is" : `${n} of your cards are`} now live on Fanatics Collect:`, "", ...ls.map(text), "",
    `See all your cards anytime at ${SITE}`, ...textNotes("Please note:", notes), "", "Thanks,", "Wheelhouse"].join("\n");
  return { subject: `${n === 1 ? "Your card is" : `${n} of your cards are`} live on Fanatics Collect`, html, body };
}
// Fanatics Buy It Now that hasn't sold after 30 days: ask whether they'd like to lower the price.
const BIN_STALE_DAYS = 30;
function binStaleEmail(c, ls) {
  const first = (c.name || "").split(/\s+/)[0] || "there", n = ls.length;
  const days = l => Math.floor(daysSince(l.liveAt || l.listedNoticeAt || l.added));
  const html = note => layout({ greet: `Hi ${first}!`, head: `${n === 1 ? "Your Buy It Now card hasn’t" : `${n} of your Buy It Now cards haven’t`} sold yet.`, note,
    body: `<p style="margin:0 0 12px">${n === 1 ? "It has" : "They have"} been listed on Fanatics Collect for a while. Would you like to lower ${n === 1 ? "the price" : "any of the prices"}? Each card links to what it has recently sold for on eBay.</p>`
      + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:500px;margin:0 auto 14px;text-align:left;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#2b2f36">${ls.map(l => `<tr><td style="border-bottom:1px solid #eceef0;padding:7px 0"><a href="${esc(l.url)}" style="color:#111111">${esc(l.title)}</a><div style="font-size:12px;color:#5b616b">SKU ${esc(l.sku)} · asking ${money(l.price)} · listed ${days(l)} days · <a href="${esc(soldCompsUrl(l))}" style="color:#5b616b">recent eBay sales</a></div></td></tr>`).join("")}</table>`
      + `<p style="margin:0 0 12px">Just reply to this email with any new prices. If you’re happy with ${n === 1 ? "the price" : "them"}, there’s nothing to do.</p>`
      + btn("See all your cards", SITE) + small("wheelhousecards.github.io/consignment"),
    notes: [], foot: [questions()] });
  const body = [`Hi ${first},`, "", `${n === 1 ? "Your Buy It Now card hasn’t" : `${n} of your Buy It Now cards haven’t`} sold yet on Fanatics Collect:`, "",
    ...ls.map(l => `- SKU ${l.sku} · ${l.title}: asking ${money(l.price)}, listed ${days(l)} days. ${l.url}`), "",
    "Would you like to lower any of the prices? Just reply with any new prices. If you’re happy with them, there’s nothing to do.", "", `See all your cards anytime at ${SITE}`, "", "Thanks,", "Wheelhouse"].join("\n");
  return { subject: `${n === 1 ? "Your Buy It Now card" : `${n} of your Buy It Now cards`}: lower the price?`, html, body };
}
function listedItems() {
  const out = [];
  S.active.filter(l => isDropoff(l) && l.plat === "pcs" && l.status !== "removed").forEach(l => {
    const c = custById(l.cust); if (!c || !c.email || isHouse(c) || c.notify === false) return;
    const fresh = (l.items || []).filter(x => x.url && !x.listedNoticeAt && !x.relistOf && !["sold", "paid", "awaiting", "unsold", "cancelled"].includes(x.status));
    if (!fresh.length) return;
    const linked = (l.items || []).filter(x => x.url).length, firstAt = fresh.map(x => x.linkedAt || "").filter(Boolean).sort()[0];
    const ready = (l.expected && linked >= l.expected) || (!l.expected && daysSince(firstAt) >= 1) || daysSince(firstAt) >= 3;
    out.push({ l, c, fresh, linked, ready });
  });
  return out;
}

// Tools → Clear out sold cards: every Sold, Paid and Archived card goes to the Removed tab (restorable there).
let coArm = false;
$("#co-go")?.addEventListener("click", async e => {
  await loadHistory();
  const list = S.all.filter(l => ["sold", "pending", "paid", "archived"].includes(l.status));
  const msg = $("#co-msg");
  if (!list.length) { msg.textContent = "There are no sold, paid or archived cards to clear out."; return; }
  if (!coArm) { coArm = true; e.target.textContent = `Click again to remove ${list.length.toLocaleString()} cards`; msg.textContent = "They move to the Removed tab, where you can restore any of them."; return; }
  coArm = false; e.target.disabled = true;
  const ok = await guarded(msg, async () => { for (let i = 0; i < list.length; i += 400) { await commit(list.slice(i, i + 400).map(softRemove)); msg.textContent = `Removed ${Math.min(i + 400, list.length).toLocaleString()} of ${list.length.toLocaleString()}…`; } });
  e.target.disabled = false; e.target.textContent = "Clear out sold cards";
  if (ok) msg.textContent = `Done: ${list.length.toLocaleString()} sold, paid and archived cards moved to the Removed tab.`;
  render();
});
