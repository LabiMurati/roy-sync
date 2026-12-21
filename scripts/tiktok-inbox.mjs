#!/usr/bin/env node
// ROY OS <- TikTok inbox (READ ONLY, never sends). Finds which TikTok chat belongs to a customer the courier couldn't reach,
// by the phone number written in the chat (sure) or by name (to check), so Telegram can take you straight to that chat.
// Reads only chats active in the last TT_DAYS days (default 7), newest first, and stops as soon as everyone is found.
// Unread chats are never opened (they stay unread for Erona). Runs on the Mac and on GitHub (cloud), like the BringPlus sync.
//
//   node scripts/tiktok-inbox.mjs --login    (Mac) opens a window, you sign in to TikTok yourself
//   echo '[{"key":0,"name":"Agim Retkoceri","phone":"045123456"}]' | node scripts/tiktok-inbox.mjs --find
import { chromium } from "playwright";
import { mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const CLOUD = process.env.ROY_CLOUD ? JSON.parse(Buffer.from(process.env.ROY_CLOUD, "base64").toString("utf8")) : null;
const HOME = CLOUD ? join(tmpdir(), "roy-tiktok") : homedir();
const PROFILE = join(HOME, ".roy-tiktok-profile");
const STATE = join(homedir(), ".roy-tiktok-state.json"); // Mac: the TikTok sign-in (cookies), only on this computer
const INDEX = join(HOME, ".roy-tiktok-index.json");     // chats already read: convId -> { nick, user, phones, time }
const DAYS = Number(process.env.TT_DAYS || 7);
const args = process.argv.slice(2);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function loggedIn(ctx) { return (await ctx.cookies("https://www.tiktok.com")).some((x) => x.name === "sessionid" && x.value); }
async function saveState(ctx) { if (CLOUD) return; try { const st = await ctx.storageState(); writeFileSync(STATE, JSON.stringify({ cookies: st.cookies })); chmodSync(STATE, 0o600); } catch {} }
async function openCtx(headless) {
  mkdirSync(HOME, { recursive: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { headless, viewport: { width: 1300, height: 900 } });
  let cookies = null;
  try { cookies = CLOUD ? CLOUD.tt : JSON.parse(readFileSync(STATE, "utf8")).cookies; } catch {}
  const far = Math.floor(Date.now() / 1000) + 60 * 864e2;
  if (cookies?.length) await ctx.addCookies(cookies.map((c) => ({ ...c, expires: c.expires > 0 ? c.expires : far }))).catch(() => {});
  return ctx;
}

async function login() {
  const ctx = await openCtx(false);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  if (!(await loggedIn(ctx))) {
    await page.goto("https://www.tiktok.com/login", { waitUntil: "domcontentloaded" }).catch(() => {});
    console.log("Hyni në TikTok (llogaria Roy Jewelry) në dritaren që u hap. Po pres deri në 15 minuta…");
    const end = Date.now() + 15 * 60_000;
    while (Date.now() < end && !(await loggedIn(ctx))) await pause(3000);
    if (!(await loggedIn(ctx))) { console.log("✗ Nuk u hy në TikTok. Provoni sërish."); await ctx.close(); return; }
  }
  await saveState(ctx);
  console.log("✓ U hy në TikTok. Mund ta mbyllni këtë dritare.");
  await pause(3000); await ctx.close();
}

// ---------- reading ----------
const loadIndex = () => { try { return JSON.parse(readFileSync(INDEX, "utf8")); } catch { return { convs: {} }; } };
const saveIndex = (ix) => { try { writeFileSync(INDEX, JSON.stringify(ix)); chmodSync(INDEX, 0o600); } catch {} };
const norm = (t) => String(t ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const phonesIn = (texts) => { const out = new Set(); for (const t of texts) for (const m of String(t).matchAll(/(?:\+|00)?\d[\d\s\-./()]{6,18}\d/g)) { const d = m[0].replace(/\D/g, ""); if (d.length >= 8 && d.length <= 13) out.add(d.slice(-8)); } return [...out]; };
/** How many days ago the list shows for a chat ("22:29" today, "Yesterday", "Friday", "12/19/2026"); null = can't tell. */
function ageDays(t) {
  t = String(t ?? "").trim(); if (/^\d{1,2}:\d{2}/.test(t)) return 0; if (/yesterday|dje/i.test(t)) return 1;
  let m = t.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return (Date.now() - new Date(+m[3], +m[1] - 1, +m[2]).getTime()) / 864e5;
  m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/); if (m) return (Date.now() - new Date(+m[1], +m[2] - 1, +m[3]).getTime()) / 864e5;
  const wd = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].findIndex((d) => t.toLowerCase().startsWith(d.slice(0, 3)));
  if (wd >= 0) return ((new Date().getDay() - wd + 7) % 7) || 7;
  return null;
}
const SCROLLER = `(() => { const it = document.querySelector('[data-e2e="dm-new-conversation-item"]'); let el = it?.parentElement;
  while (el && !(el.scrollHeight > el.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement; return el; })()`;

async function inboxFrame(page) {
  await page.goto("https://www.tiktok.com/messages", { waitUntil: "domcontentloaded" }).catch(() => {});
  for (let i = 0; i < 30; i++) {
    for (const f of page.frames()) if (await f.locator('[data-e2e="dm-new-conversation-item"]').first().count().catch(() => 0)) return f;
    await pause(1000);
  }
  return null;
}
/** Chats active in the last DAYS days, newest first. */
async function listConvs(frame) {
  const seen = new Map(); let old = false;
  for (let step = 0; step < 80 && !old; step++) {
    const rows = await frame.$$eval('[data-e2e="dm-new-conversation-item"]', (els) => els.map((el) => ({
      id: el.getAttribute("data-conv-id"),
      nick: el.querySelector('[data-e2e="dm-new-conversation-nickname"]')?.textContent?.trim() ?? "",
      time: el.querySelector('[class*="SpanInfoTime"]')?.textContent?.trim() ?? "",
      unread: !!el.querySelector('[class*="Unread"],[class*="unread"],[class*="Badge"],[class*="badge"]') || /unread/i.test(el.getAttribute("aria-label") ?? ""),
    }))).catch(() => []);
    const before = seen.size;
    for (const r of rows) { if (!r.id || seen.has(r.id)) continue; const a = ageDays(r.time); if (a != null && a > DAYS) { old = true; continue; } seen.set(r.id, r); }
    const moved = await frame.evaluate(`(() => { const el = ${SCROLLER}; if (!el) return false; const t = el.scrollTop; el.scrollTop = t + el.clientHeight * 0.9; return el.scrollTop > t; })()`).catch(() => false);
    await pause(800);
    if (!moved && seen.size === before) break;
  }
  return [...seen.values()];
}
async function readConv(frame, conv) {
  await frame.evaluate(`(() => { const el = ${SCROLLER}; if (el) el.scrollTop = 0; })()`).catch(() => {});
  let row = frame.locator(`[data-conv-id="${conv.id}"]`).first();
  for (let i = 0; i < 40 && !(await row.count().catch(() => 0)); i++) {
    await frame.evaluate(`(() => { const el = ${SCROLLER}; if (el) el.scrollTop += el.clientHeight * 0.8; })()`).catch(() => {});
    await pause(400); row = frame.locator(`[data-conv-id="${conv.id}"]`).first();
  }
  if (!(await row.count().catch(() => 0))) return null;
  await row.click({ timeout: 8000 }).catch(() => {});
  let user = "";
  for (let i = 0; i < 20 && !user; i++) {
    await pause(500);
    const h = await frame.$eval('[data-e2e="dm-new-chatbox"]', (box) => ({ nick: box.querySelector('[data-e2e="dm-new-chat-nickname"]')?.textContent?.trim() ?? "",
      user: box.querySelector('[data-e2e="chat-uniqueid"]')?.textContent?.trim() || (box.querySelector('a[href^="/@"]')?.getAttribute("href") ?? "").replace(/^\//, "") })).catch(() => null);
    if (h?.user && (!conv.nick || !h.nick || h.nick === conv.nick)) user = h.user.replace(/^@?/, "@");
  }
  if (!user) return null;
  for (let i = 0; i < 6; i++) { // older messages: the order details are usually near the start
    const more = await frame.evaluate(() => { const list = document.querySelector('[data-e2e="dm-new-message-list"]'); let el = list;
      while (el && !(el.scrollHeight > el.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
      if (!el) return false; const t = el.scrollTop; el.scrollTop = 0; return t > 0; }).catch(() => false);
    await pause(800); if (!more) break;
  }
  const texts = await frame.$$eval('[data-e2e="dm-new-message-text"]', (els) => els.map((e) => e.textContent ?? "")).catch(() => []);
  return { nick: conv.nick, user, phones: phonesIn(texts), time: conv.time, at: Date.now() };
}
const SHOP_UID = "7570704735650022411";
/** The customer's TikTok user id, taken from the conversation id (0:1:<uid>:<uid>): opens the chat directly via /messages?u=<uid>. */
const uidOf = (convId) => String(convId ?? "").split(":").slice(2).find((x) => /^\d{6,}$/.test(x) && x !== SHOP_UID) ?? "";
const digitsOf = (p) => String(p ?? "").replace(/\D/g, "").slice(-8);
function byPhone(ix, t) { const d = digitsOf(t.phone); if (d.length !== 8) return null; const hit = Object.entries(ix.convs).filter(([, c]) => c.phones?.includes(d)).sort((a, b) => b[1].at - a[1].at)[0]; return hit ? { user: hit[1].user, nick: hit[1].nick, uid: uidOf(hit[0]), by: "phone" } : null; }
function nameScore(c, name) {
  const parts = norm(name).split(" ").filter((x) => x.length >= 2); if (parts.length < 2) return 0;
  const first = parts[0], last = parts[parts.length - 1]; const n = norm(c.nick), nn = n.replace(/ /g, ""), u = norm(c.user).replace(/ /g, "");
  if ((nn.includes(first) && nn.includes(last)) || (u.includes(first) && u.includes(last))) return 2;
  if (n.split(" ").includes(last) && n.split(" ")[0]?.[0] === first[0]) return 1;
  if (nn.includes(last) || u.includes(last)) return 1;
  return 0;
}
function byName(ix, t) { const hits = Object.entries(ix.convs).map(([id, c]) => [c, nameScore(c, t.name), id]).filter(([, s]) => s >= 2); return hits.length === 1 ? { user: hits[0][0].user, nick: hits[0][0].nick, uid: uidOf(hits[0][2]), by: "name" } : null; }

async function find(targets) {
  const ix = loadIndex(); const done = new Map();
  for (const t of targets) { const h = byPhone(ix, t); if (h) done.set(t.key, h); }
  if (done.size === targets.length) return targets.map((t) => ({ key: t.key, ...done.get(t.key) }));
  const ctx = await openCtx(true);
  try {
    if (!(await loggedIn(ctx))) return targets.map((t) => ({ key: t.key, ...(done.get(t.key) ?? {}), error: "login" }));
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const frame = await inboxFrame(page); if (!frame) return targets.map((t) => ({ key: t.key, ...(done.get(t.key) ?? {}), error: "inbox" }));
    const list = await listConvs(frame); const t0 = Date.now(); const budget = Number(process.env.TT_BUDGET || 120_000);
    const open = (t) => targets.filter((x) => !done.has(x.key));
    // chats whose name looks like a missing customer first, then the rest (newest first); stop as soon as all are found by phone
    const rank = (c) => Math.max(0, ...open().map((t) => nameScore(c, t.name)));
    const order = [...list].sort((a, b) => rank(b) - rank(a));
    for (const c of order) {
      if (!open().length || Date.now() - t0 > budget) break;
      if (c.unread) continue;
      const old = ix.convs[c.id]; if (old && old.time === c.time) continue;
      const r = await readConv(frame, c); if (!r) continue; ix.convs[c.id] = r;
      for (const t of open()) { const h = byPhone({ convs: { x: r } }, t); if (h) done.set(t.key, h); }
    }
    // keep only chats of the last DAYS days in the index
    const keep = new Set(list.map((c) => c.id)); for (const k of Object.keys(ix.convs)) if (!keep.has(k)) delete ix.convs[k];
    saveIndex(ix); await saveState(ctx);
    return targets.map((t) => ({ key: t.key, ...(done.get(t.key) ?? byName(ix, t) ?? {}) }));
  } finally { await ctx.close().catch(() => {}); }
}

const readStdin = async () => { let d = ""; for await (const ch of process.stdin) d += ch; return d; };
if (args.includes("--login")) await login();
else if (args.includes("--find")) { const t = JSON.parse((await readStdin()) || "[]"); console.log(JSON.stringify(t.length ? await find(t) : [])); }
else console.log("Përdorimi: --login | --find");
process.exit(0);
