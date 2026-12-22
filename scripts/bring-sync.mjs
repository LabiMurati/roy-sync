#!/usr/bin/env node
// ROY JEWELRY OS <- BringPlus sync. Runs on your Mac. Reads your parcel list from bringplus-ks.com and registers new parcels as orders.
//
//   node scripts/bring-sync.mjs --login          first time: opens a window, you sign in to BringPlus yourself
//   node scripts/bring-sync.mjs --dry            shows what would happen, changes nothing
//   node scripts/bring-sync.mjs --since 20.11.2026   only parcels registered on/after that date (default: last 3 days)
//   node scripts/bring-sync.mjs                  real run
//
// Passwords: BringPlus -> typed only in the browser window, stays in the local browser profile (~/.roy-bring-profile).
//            ROY OS    -> asked once in this Terminal (hidden), kept in the macOS Keychain. Nothing is written to the project.
import { chromium } from "playwright";
import { createClient } from "@supabase/supabase-js";
import { readFileSync, mkdirSync, rmSync, statSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const LOGIN = has("--login"), DRY = has("--dry");
const PROFILE = join(homedir(), ".roy-bring-profile");
const KEYCHAIN = "roy-os-sync";
// Cloud mode (GitHub Actions): everything comes from one secret ROY_CLOUD (base64 JSON), nothing from this Mac's Keychain/profile.
const CLOUD = process.env.ROY_CLOUD ? JSON.parse(Buffer.from(process.env.ROY_CLOUD, "base64").toString("utf8")) : null;
if (CLOUD) { const _log = console.log; console.log = (...a) => { const t = String(a[0] ?? ""); if (/^(Përfundoi|Gabim|Pagesat|Kujdes|Probleme|BringPlus:|\d+ njoftime|Një sinkronizim|Përmbledhja)/.test(t)) _log(...a); }; } // keep customer names out of public logs
const POSTAGE = [[/koso/i, "Kosovë", 2.5], [/alban|shqip/i, "Shqipëri", 6], [/macedon|maqed/i, "Maqedoni e Veriut", 6]];
const COUNTRY_BY_FLAG = (alt) => (POSTAGE.find(([re]) => re.test(alt)) ?? [null, "Kosovë", 2.5]).slice(1);
// BringPlus status -> how far the order should go in ROY OS. null = do not import.
const FLOW = { "E regjistruar": [], "Në magazinë": [], "Problematike": [], "Për refuzim": [], "Në shpërndarje": ["shipped"],
  "E dorëzuar": ["shipped", "delivered"], "Gati për likuidim": ["shipped", "delivered"], "E likuiduar": ["shipped", "delivered"], "E kthyer": null };

function env() {
  if (CLOUD) return { url: CLOUD.url, anon: CLOUD.anon };
  const t = readFileSync(new URL("../.env.local", import.meta.url), "utf8");
  const g = (k) => t.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim().replace(/^["']|["']$/g, "");
  return { url: g("NEXT_PUBLIC_SUPABASE_URL"), anon: g("NEXT_PUBLIC_SUPABASE_ANON_KEY") };
}
const kc = (acct) => { if (CLOUD) return CLOUD.kc?.[acct] ?? ""; try { return execFileSync("security", ["find-generic-password", "-a", acct, "-s", KEYCHAIN, "-w"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return ""; } };
const kcSet = (acct, v) => spawnSync("security", ["add-generic-password", "-U", "-a", acct, "-s", KEYCHAIN, "-w", v], { stdio: "ignore" }).status === 0;
/** Sends to the work chat by default; pass a chat id to send elsewhere (the AI chat). */
async function tgSend(text, toChat, html = false, silent = false, extra = null) {
  const token = kc("tg_token"), chat = toChat || kc("tg_chat"); if (!token || !chat) return false;
  // Telegram refuses bursts (HTTP 429 "Too Many Requests"); before, such a message was lost for good. Now it waits and retries.
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chat, text: text.slice(0, 3500), disable_web_page_preview: true, ...(html ? { parse_mode: "HTML" } : {}), ...(silent ? { disable_notification: true } : {}), ...(extra ?? {}) }), signal: AbortSignal.timeout(20_000) });
      if (r.ok) return true;
      const j = await r.json().catch(() => ({}));
      if (html && r.status === 400) return tgSend(text.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"), toChat, false, silent, null); // markup refused: send it plain
      if (r.status !== 429 && r.status < 500) { console.log(`Kujdes: Telegram e refuzoi mesazhin (${r.status}): ${j.description ?? ""}`); return false; }
      await new Promise((res) => setTimeout(res, ((j.parameters?.retry_after ?? 3) + 1) * 1000));
    } catch { await new Promise((res) => setTimeout(res, 3000)); }
  }
  console.log("Kujdes: një njoftim Telegram nuk u dërgua pas 5 provave.");
  return false;
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Problem / refusal / courier-comment cards: find the customer's chat (Facebook by the phone written in the chat, else TikTok) and add a button that opens it. Read only. */
async function attachChats(db, orgId, items) {
  if (!items.length) return;
  const pending = [];
  for (const m of items) {
    const d = String(m.p.phone ?? "").replace(/\D/g, "").slice(-8); let hit = null;
    if (d.length === 8) { try {
      const { data } = await db.rpc("courier_find_chat", { p_org: orgId, p_digits: d }); const h = (data ?? [])[0];
      if (h) { const { data: c } = await db.from("social_contacts").select("link").eq("org_id", orgId).eq("platform", h.platform).eq("user_id", h.user_id).limit(1);
        hit = { where: h.platform === "instagram" ? "Instagram" : "Facebook", link: c?.[0]?.link || `https://business.facebook.com/latest/inbox/${h.platform === "instagram" ? "instagram" : "messenger"}`, sure: true }; }
    } catch {} }
    if (hit) m.chatHit = hit; else pending.push(m);
  }
  if (pending.length) { try {
    const r = spawnSync(process.execPath, [new URL("./tiktok-inbox.mjs", import.meta.url).pathname, "--find"], { input: JSON.stringify(pending.map((m, i) => ({ key: i, name: m.p.name, phone: m.p.phone }))), timeout: 100_000, encoding: "utf8", env: { ...process.env, TT_BUDGET: "60000" } });
    for (const x of JSON.parse(String(r.stdout || "[]").trim().split("\n").pop() || "[]")) if (x.user && pending[x.key]) pending[x.key].chatHit = { where: "TikTok", user: x.user, link: x.uid ? `https://www.tiktok.com/messages?u=${x.uid}` : `https://www.tiktok.com/${x.user}`, direct: !!x.uid, profile: `https://www.tiktok.com/${x.user}`, sure: x.by === "phone" };
  } catch {} }
  const REFUSE_TEXT = "Pershendetje, posta na njoftoi qe porosia juaj eshte per refuzim. A ka ndonje problem? Nese e doni ende porosine, na shkruani ketu dhe ia kalojme postierit. Faleminderit!";
  const PROBLEM_TEXT = "Pershendetje, posta na njoftoi qe ka nje problem me dergesen tuaj dhe postieri nuk ju ka kontaktuar dot. Ju lutem na shkruani ketu numrin e telefonit dhe adresen e sakte, qe t'ia kalojme postierit. Faleminderit!";
  for (const m of items) {
    // one generated message per parcel and kind (refusal / problem): never offered twice for the same parcel
    const refuse = /refuz/i.test(m.p.status || ""); const text = refuse ? REFUSE_TEXT : PROBLEM_TEXT; const key = refuse ? `msgbtn:${m.p.id}` : `msgbtn:p:${m.p.id}`;
    try { const { data: fresh } = await db.rpc("bring_notify", { p_org: orgId, p_key: key, p_title: `Mesazhi për klientin u përgatit: ${m.p.id}`, p_body: text, p_sev: "info" });
      try { await db.from("notifications").update({ read_at: new Date().toISOString() }).eq("org_id", orgId).eq("dedupe_key", key); } catch {}
      if (fresh) m.msg = text; else m.msgDone = true; } catch {}
  }
  for (const m of items) { const h = m.chatHit;
    m.t += h ? `\n📍 Biseda: <b>${esc(h.where)}</b>${h.user ? " " + esc(h.user) : ""}${h.sure ? " ✓ e gjetur me numrin e telefonit" : " (e gjetur me emrin, kontrollojeni)"}${h.user && !h.direct ? "\nℹ️ Butoni hap profilin në TikTok: shtypni “Message”." : ""}` : "\n📍 Biseda nuk u gjet (Facebook / TikTok, 7 ditët e fundit)";
    if (m.msg) m.t += `\n\n✉️ Mesazhi për klientin:\n<code>${esc(m.msg)}</code>`;
    if (m.msgDone) m.t += "\nℹ️ Mesazhi për këtë porosi është dhënë më herët (mos e dërgoni sërish).";
    const rows = []; if (m.msg) rows.push([{ text: "📋 Kopjo mesazhin", copy_text: { text: m.msg } }]); if (h) rows.push([{ text: `💬 Hap bisedën në ${h.where}`, url: h.link }]); if (h?.direct) rows.push([{ text: "📱 Në iPhone: profili → Message", url: h.profile }]);
    if (rows.length) m.extra = { reply_markup: { inline_keyboard: rows } }; }
}
/** Bot profile texts in Telegram (description + short description). */
async function botProfile() {
  const token = kc("tg_token"); if (!token) return false;
  const call = (m, b) => fetch(`https://api.telegram.org/bot${token}/${m}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b), signal: AbortSignal.timeout(20_000) }).then((r) => r.json()).then((j) => !!j.ok).catch(() => false);
  const a = await call("setMyDescription", { description: "💍 Roy Jewelry – asistenti i biznesit.\n\nKëtu vijnë njoftimet për porositë, dërgesat me BringPlus, pagesat, lista e mëngjesit dhe përmbledhja e ditës." });
  const b = await call("setMyShortDescription", { short_description: "💍 Roy Jewelry · porositë, dërgesat dhe pagesat në një vend" });
  return a && b;
}
// Telegram message formatting: escape for HTML, names "Agim Retkoceri" (not "agim retkoceri"), first letter capital.
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cap = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase("sq").replace(/(^|[\s\-'’.(])(\p{L})/gu, (m, a, b) => a + b.toLocaleUpperCase("sq"));
const first = (s) => { const t = String(s ?? "").trim().replace(/\s+/g, " "); return t ? t[0].toLocaleUpperCase("sq") + t.slice(1) : t; };
const STATUS_ICON = (st) => /shpërndarje/i.test(st) ? "🚚" : /magazin|depo/i.test(st) ? "🏬" : /pickup/i.test(st) ? "📍" : /regjistruar/i.test(st) ? "📝" : "🔄";
async function setupTelegram() {
  console.log("1) Te Telegram hapni @BotFather, shkruani /newbot dhe ndiqni hapat. Ai ju jep një çelës (token).\n2) Hapni botin e ri dhe shtypni START (ose shkruani 'hi').\n");
  const token = (await ask("Ngjitni çelësin e botit këtu (nuk shfaqet): ", true)).trim();
  const me = await fetch(`https://api.telegram.org/bot${token}/getMe`).then((r) => r.json()).catch(() => null);
  if (!me?.ok) throw new Error("Çelësi nuk u pranua nga Telegram.");
  console.log(`Boti: @${me.result.username}. Tani hapni këtë bot në Telegram dhe shkruani 'hi'. Po pres deri në 2 minuta…`);
  let chat = "";
  for (let i = 0; i < 40 && !chat; i++) {
    const u = await fetch(`https://api.telegram.org/bot${token}/getUpdates`).then((r) => r.json()).catch(() => null);
    const m = u?.result?.filter((x) => x.message?.chat?.type === "private").pop(); if (m) chat = String(m.message.chat.id);
    if (!chat) await new Promise((r) => setTimeout(r, 3000));
  }
  if (!chat) throw new Error("Nuk mora asnjë mesazh nga boti. Provoni sërish: node scripts/bring-sync.mjs --telegram");
  if (!kcSet("tg_token", token) || !kcSet("tg_chat", chat)) throw new Error("Keychain nuk e ruajti çelësin.");
  console.log((await tgSend("ROY JEWELRY OS: njoftimet nga BringPlus do të vijnë këtu.")) ? "U lidh. Duhet të keni marrë një mesazh provë në Telegram." : "U ruajt, por mesazhi provë nuk u dërgua.");
}
function ask(q, hidden) {
  return new Promise((res) => {
    process.stdout.write(q);
    const { stdin } = process; let s = "";
    stdin.setRawMode?.(true); stdin.resume(); stdin.setEncoding("utf8");
    const on = (c) => {
      if (c === "\u0003") process.exit(1);
      if (c === "\r" || c === "\n") { stdin.setRawMode?.(false); stdin.pause(); stdin.off("data", on); process.stdout.write("\n"); res(s); return; }
      if (c === "\u007f") { s = s.slice(0, -1); return; }
      s += c; if (!hidden) process.stdout.write(c);
    };
    stdin.on("data", on);
  });
}
async function osCredentials() {
  let email = kc("email"), pass = email ? kc(email) : "";
  if (!email || !pass) {
    email = (await ask("Email-i i hyrjes në ROY JEWELRY OS: ", false)).trim();
    pass = await ask("Fjalëkalimi (nuk shfaqet): ", true);
    execFileSync("security", ["add-generic-password", "-U", "-a", "email", "-s", KEYCHAIN, "-w", email]);
    const p = (await import("node:child_process")).spawnSync("security", ["add-generic-password", "-U", "-a", email, "-s", KEYCHAIN, "-w", pass], { stdio: "ignore" });
    if (p.status !== 0) console.log("(Keychain nuk e ruajti — do ta pyes sërish herës tjetër.)");
  }
  return { email, pass };
}

// ---------- BringPlus ----------
async function openCtx(headless) {
  if (!CLOUD) {
    let err;
    for (let i = 0; i < 4; i++) {
      try { return await chromium.launchPersistentContext(PROFILE, { headless, viewport: { width: 1500, height: 1000 } }); }
      catch (e) { err = e; await new Promise((r) => setTimeout(r, 3000)); }
    }
    throw err;
  }
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ storageState: CLOUD.state, viewport: { width: 1500, height: 1000 } });
  const close = ctx.close.bind(ctx); ctx.close = async () => { await close(); await browser.close(); };
  return ctx;
}
async function readParcels() {
  const ctx = await openCtx(!LOGIN);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto("https://bringplus-ks.com/parcels", { waitUntil: "domcontentloaded" });
  const ready = () => page.waitForSelector("table.p-datatable-table tbody tr td", { timeout: LOGIN ? 300000 : 25000 });
  try { if (LOGIN) console.log("Hyni në BringPlus në dritaren që u hap (kod SMS/CAPTCHA po ashtu). Skripti vazhdon vetë kur shfaqet lista e dërgesave."); await ready(); }
  catch { await ctx.close(); throw new Error(LOGIN ? "Lista e dërgesave nuk u hap brenda 5 minutave." : "Nuk jeni i futur në BringPlus. Nisni një herë me:  node scripts/bring-sync.mjs --login"); }
  if (LOGIN) { console.log("U hyre. Sesioni u ruajt në këtë Mac. Tani nisni:  node scripts/bring-sync.mjs --dry"); await ctx.close(); process.exit(0); }
  const seen = new Map();
  for (let guard = 0; guard < 60; guard++) {
    await page.waitForTimeout(600);
    const rows = await page.$$eval("table.p-datatable-table tbody tr", (trs) => trs.map((tr) => {
      const td = [...tr.querySelectorAll("td")]; if (td.length < 10) return null;
      const txt = (el) => (el?.innerText ?? "").replace(/ /g, " ").trim();
      const cust = td[5].querySelector(".parcel-customer-text"); const lines = (cust?.innerText ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
      const dates = [...td[7].querySelectorAll(".parcel-status-dates__item")].map((d) => ({ s: d.getAttribute("title"), t: txt(d.querySelector("small")) }));
      return { id: txt(td[3]), courier: txt(td[4]), line1: lines[0] ?? "", line2: lines.slice(1).join(", "), flag: td[5].querySelector("img.parcel-country-flag")?.getAttribute("alt") ?? "",
        product: (td[6].querySelector("[title]")?.getAttribute("title") ?? txt(td[6]).split("\n")[0]).trim(), status: td[2].querySelector("[title]")?.getAttribute("title") ?? "", dates, comment: txt(td[8]), value: txt(td[9]) };
    }).filter(Boolean));
    for (const r of rows) seen.set(r.id, r);
    const next = await page.$(".p-paginator-next:not([disabled]):not(.p-disabled)");
    if (!next) break;
    const first = rows[0]?.id; await next.click();
    await page.waitForFunction((f) => document.querySelector("table.p-datatable-table tbody tr td:nth-child(4)")?.innerText.trim() !== f, first, { timeout: 15000 }).catch(() => {});
  }
  await ctx.close();
  return [...seen.values()];
}
// Payouts BringPlus owes the shop ("Pagesat ndaj shitësve"): read only, used for phone notifications.
async function readPayouts() {
  const ctx = await openCtx(true);
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto("https://bringplus-ks.com/merchant-payouts", { waitUntil: "domcontentloaded" });
    // BringPlus is sometimes slow ("Loading"): wait, and once reload before giving up
    let ok = await page.waitForSelector("tbody tr td", { timeout: 45000 }).then(() => true, () => false);
    if (!ok) { await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {}); ok = await page.waitForSelector("tbody tr td", { timeout: 45000 }).then(() => true, () => false); }
    if (!ok) { const t = (await page.evaluate(() => document.body.innerText).catch(() => "")).replace(/\s+/g, " ").slice(0, 300); throw new Error(`nuk u gjet tabela (${page.url()}) — faqja tregon: ${t}`); }
    await page.waitForTimeout(800);
    const rows = await page.$$eval("tbody tr", (trs) => trs.map((tr) => [...tr.querySelectorAll("td")].map((td) => (td.innerText ?? "").replace(/\s+/g, " ").trim())));
    // Tolerant reading: dates with "/" or ".", with or without seconds; amounts like "12,50 €", "€ 12.50", "12,50 EUR";
    // any status word (before, an unknown status or date format made the payout silently skipped -> no notification).
    const DATE = /^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})(?:[ ,T]+\d{1,2}:\d{2}(?::\d{2})?)?$/;
    const isMoney = (x) => /\d/.test(x) && /€|\beur\b/i.test(x) && !/\(/.test(x);
    return rows.map((c) => {
      const id = c.slice(1).find((x) => /^#?\d{1,8}$/.test(x))?.replace("#", ""); if (!id) return null; // c[0] is the row number, not the payout id
      const euro = c.filter(isMoney);
      const status = c.find((x) => /dërgesë|dergese|pranuar|krijuar|paguar|dorëzuar|likuid|pritje|proces|aprovuar|konfirmuar|refuzuar|anuluar|transfer|përfunduar|perfunduar|gati|derguar|dërguar/i.test(x) && !/^\d/.test(x) && !isMoney(x)) ?? "";
      const created = c.find((x) => DATE.test(x)) ?? "";
      const m = created.match(DATE);
      return { id, status: status || "pa status", amount: euro[euro.length - 1] ?? "", parcels: c.find((x) => /^\d+ \(.*\)$/.test(x)) ?? "", period: c.find((x) => /^\d{1,2}[\/.]\d{1,2}[\/.]\d{4}\s*-\s*\d{1,2}[\/.]\d{1,2}[\/.]\d{4}$/.test(x)) ?? "",
        createdAt: m ? new Date(`${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T00:00:00`) : null };
    }).filter(Boolean);
  } finally { await ctx.close(); }
}
const addDaysLocal = (d, n) => new Date(d.getTime() + n * 864e5);
const toDate = (s) => { const m = s?.match(/(\d{2})\.(\d{2})\.(\d{4})/); return m ? new Date(`${m[3]}-${m[2]}-${m[1]}T00:00:00`) : null; };
function normalise(r) {
  const m = r.line1.match(/^(.*?)\s*\(([^)]*)\)\s*$/); const name = (m ? m[1] : r.line1).replace(/^[\s:;,.\-]+|[\s:;,.\-]+$/g, "").replace(/\s+/g, " "), phone = (m ? m[2] : "").replace(/[^\d+]/g, "");
  const parts = r.line2.split(",").map((x) => x.trim()).filter(Boolean); const city = parts.length > 1 ? parts[parts.length - 1] : parts[0] ?? ""; const address = parts.length > 1 ? parts.slice(0, -1).join(", ") : parts[0] ?? "";
  const [country, cost] = COUNTRY_BY_FLAG(r.flag); const total = Number((r.value.match(/[\d.,]+/)?.[0] ?? "0").replace(",", "."));
  const created = toDate(r.dates.find((d) => d.s === "E regjistruar")?.t ?? r.dates[0]?.t);
  return { id: r.id, name, phone, address, city, country, cost, total, product: r.product || "Produkt", status: r.status, created, comment: (r.comment || "").replace(/\s+/g, " ").trim(), statusDate: toDate(r.dates.find((d) => d.s === r.status)?.t), deliveredDate: toDate(r.dates.find((d) => d.s === "E dorëzuar")?.t) };
}

// ---------- ROY OS ----------

// ---------- History import (BringPlus Excel export, converted to JSON) ----------
// node scripts/bring-sync.mjs --history ~/Downloads/bring-history.json          -> dry run (default)
// node scripts/bring-sync.mjs --history ~/Downloads/bring-history.json --apply  -> writes
// History lines are plain order lines (no stock movement): your counted stock already reflects past sales.
async function history() {
  const file = val("--history").replace(/^~/, homedir()); const APPLY = has("--apply");
  const rows = JSON.parse(readFileSync(file, "utf8"));
  const { url, anon } = env(); const { email, pass } = await osCredentials();
  const db = createClient(url, anon, { auth: { persistSession: false } });
  const { error: le } = await db.auth.signInWithPassword({ email, password: pass }); if (le) throw new Error("Hyrja në ROY OS dështoi.");
  const { data: orgId } = await db.rpc("bootstrap_org"); if (!orgId) throw new Error("Nuk u gjet organizata.");
  const norm = (t) => (t ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  const digits = (t) => String(t ?? "").replace(/\D/g, "").slice(-8);
  const { data: existing } = await db.from("orders").select("id,phone,customer_name,total,status,tracking_number,idempotency_key").eq("org_id", orgId).limit(5000);
  const used = new Set(); const byKey = new Map();
  for (const o of existing ?? []) { if (o.tracking_number) byKey.set(String(o.tracking_number), o); if (o.idempotency_key) byKey.set(o.idempotency_key.replace(/^bringx?:/, ""), o); }
  if (has("--fix-dates")) {
    let ok = 0, miss = 0, bad = 0;
    for (const r of rows) {
      const o = byKey.get(r.id); if (!o) { miss++; continue; }
      const { error } = await db.rpc("bring_set_created", { p_order: o.id, p_at: new Date(r.created).toISOString() });
      if (error) { bad++; if (bad === 1) console.log("Gabim: " + error.message); } else ok++;
    }
    console.log(`Datat e vërteta u vendosën te ${ok} porosi. Pa porosi përkatëse: ${miss}. Gabime: ${bad}.`); return;
  }
  const pool = (existing ?? []).filter((o) => o.status !== "cancelled");
  const { data: prods } = await db.from("products").select("name,purchase_price").eq("org_id", orgId).eq("archived", false).limit(2000);
  const cost = new Map((prods ?? []).map((p) => [norm(p.name), Number(p.purchase_price) || 0]));
  const FLOW = { Krijuar: [], "Ne shperndarje": ["shipped"], Dorezuar: ["shipped", "delivered"], Likuiduar: ["shipped", "delivered"], "Gati per likuidim": ["shipped", "delivered"], Kthyer: ["shipped", "return"] };
  const COUNTRY = { Kosove: "Kosovë", Shqiperi: "Shqipëri", Maqedoni: "Maqedoni e Veriut" };
  const stats = { create: 0, dup: 0, bad: 0, failed: [] }; const t0 = new Date().toISOString(); let dateWarn = false;
  rows.sort((a, b) => a.created.localeCompare(b.created));
  for (const r of rows) {
    const fee = Number(r.fee) || 0, price = Math.max(0, Number(r.price) || 0), total = Math.max(0, price + fee);
    const flow = FLOW[r.status]; if (!flow || !r.name) { stats.bad++; continue; }
    // duplicate: same BringPlus id / tracking number, else same phone + same amount (or same name), each existing order used once
    let dup = byKey.get(r.id); if (dup) used.add(dup.id);
    if (!dup) dup = pool.find((o) => !used.has(o.id) && digits(o.phone) === digits(r.phone) && digits(r.phone).length >= 6 && (Math.abs(Number(o.total) - total) < 0.01 || Math.abs(Number(o.total) - price) < 0.01 || norm(o.customer_name) === norm(r.name)));
    if (dup) { used.add(dup.id); stats.dup++; continue; }
    const when = new Date(r.created); const country = COUNTRY[r.country] ?? "Kosovë";
    console.log(`${APPLY ? "" : "[prova] "}+ ${r.id}  ${r.created.slice(0, 10)}  ${r.name}  ${country}  ${price}€ + ${fee}€  ${r.product}  [${r.status}]`);
    stats.create++; if (!APPLY) continue;
    const { data: oid, error } = await db.rpc("create_order", { p_org: orgId, p_order: { customer_name: r.name, phone: r.phone || "-", address: r.address || "-", city: r.city || "-", country, channel: "manual", status: "confirmed", courier: "BringPlus", tracking_number: r.id, courier_cost: fee, shipping_price: fee, idempotency_key: `bringx:${r.id}` },
      p_items: [{ product_name: r.product || "Produkt", quantity: 1, unit_price: price, unit_cost: cost.get(norm(r.product)) ?? 0 }] });
    if (error) { stats.failed.push([r.id, error.message]); continue; }
    const { error: de } = await db.rpc("bring_set_created", { p_order: oid, p_at: when.toISOString() }); if (de && !dateWarn) { dateWarn = true; console.log("Kujdes: data e porosisë nuk u ndryshua: " + de.message); }
    let st = "confirmed";
    for (const step of flow) {
      if (step === "return") {
        const { data: items } = await db.from("order_items").select("id,quantity").eq("order_id", oid);
        for (const it of items ?? []) { const { error: e2 } = await db.rpc("receive_return", { p_item: it.id, p_qty: it.quantity, p_sellable: true }); if (e2) stats.failed.push([r.id, "kthimi: " + e2.message]); }
      } else { const { error: e1 } = await db.rpc("set_order_status", { p_order: oid, p_to: step, p_note: "BringPlus (histori)" }); if (e1) { stats.failed.push([r.id, e1.message]); break; } st = step; }
    }
  }
  if (APPLY) await db.from("notifications").update({ resolved_at: new Date().toISOString() }).eq("org_id", orgId).eq("kind", "order").is("resolved_at", null).gte("created_at", t0);
  console.log(`\n${APPLY ? "U regjistruan" : "Do të regjistroheshin (provë)"}: ${stats.create} porosi të reja. Dublikata të anashkaluara: ${stats.dup}. Pa status të njohur: ${stats.bad}.`);
  if (stats.failed.length) console.log("Probleme:", stats.failed.map(([i, w]) => `${i}: ${w}`).join("; "));
  if (!APPLY) console.log("Asgjë nuk u ndryshua. Për ta regjistruar vërtet, shtoni --apply në fund të komandës.");
}

// node scripts/bring-sync.mjs --export-cloud : puts ONE secret (ROY_CLOUD) on the clipboard for GitHub. It holds sign-ins; never paste it in a chat.
async function exportCloud() {
  const { url, anon } = env(); const { email, pass } = await osCredentials();
  const ctx = await chromium.launchPersistentContext(PROFILE, { headless: true, viewport: { width: 1500, height: 1000 } });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto("https://bringplus-ks.com/parcels", { waitUntil: "domcontentloaded" });
  try { await page.waitForSelector("table.p-datatable-table tbody tr td", { timeout: 25000 }); }
  catch { await ctx.close(); throw new Error("Nuk jeni i futur në BringPlus. Nisni:  node scripts/bring-sync.mjs --login"); }
  const state = await ctx.storageState(); await ctx.close();
  const blob = { url, anon, state, kc: { email, [email]: pass, tg_token: kc("tg_token"), tg_chat: kc("tg_chat") } };
  const b64 = Buffer.from(JSON.stringify(blob)).toString("base64");
  const r = spawnSync("pbcopy", { input: b64 });
  console.log(r.status === 0 ? `U kopjua në clipboard (${Math.round(b64.length / 1024)} KB). Ngjitni te GitHub si sekret me emrin ROY_CLOUD. Mos e ngjitni askund tjetër.` : "pbcopy dështoi.");
}
/** Weekly market research files (research/*.json, written by Claude's scheduled research) go into ROY OS once. Mac only: needs the Keychain sign-in. */
function saveResearch() {
  try {
    const dir = new URL("../research/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}.*\.json$/.test(n))) {
      const path = new URL(f, dir).pathname;
      try { statSync(path + ".done"); continue; } catch {}
      const r = spawnSync(process.execPath, [new URL("./save-research.mjs", import.meta.url).pathname, path], { encoding: "utf8", timeout: 60_000 });
      writeFileSync(path + ".log", (r.stdout || "") + (r.stderr || ""));
      if (r.status === 0) writeFileSync(path + ".done", new Date().toISOString());
    }
  } catch {}
}

async function main() {
  if (has("--telegram")) return setupTelegram();
  if (val("--history")) return history();
  if (has("--export-cloud")) return exportCloud();
  if (LOGIN) return readParcels();
  if (!CLOUD) saveResearch();
  // One run at a time: two browsers on the same profile break the BringPlus session ("Nuk jeni i futur").
  const LOCK = "/tmp/roy-bring-sync.lock";
  try { if (Date.now() - statSync(LOCK).mtimeMs > 5 * 60 * 1000) rmSync(LOCK, { recursive: true, force: true }); } catch {}
  try { mkdirSync(LOCK); } catch { console.log("Një sinkronizim tjetër po ekzekutohet tani; kjo nisje u anashkalua."); return; }
  process.on("exit", () => { try { rmSync(LOCK, { recursive: true, force: true }); } catch {} });
  const { url, anon } = env(); if (!url || !anon) throw new Error("Mungon NEXT_PUBLIC_SUPABASE_URL ose ANON_KEY në .env.local.");
  const parcels = (await readParcels()).map(normalise);
  console.log(`BringPlus: ${parcels.length} dërgesa u lexuan.`);
  let payouts = [], payoutErr = ""; try { payouts = await readPayouts(); } catch (e) { payoutErr = e.message.split("\n")[0].slice(0, 200); console.log("Pagesat nuk u lexuan: " + payoutErr); }
  // One slow page is not a problem: warn only when the payouts page has failed for more than 2 hours in a row.
  const FAIL = "/tmp/roy-payout-fail";
  if (!payoutErr) { try { rmSync(FAIL, { force: true }); } catch {} }
  else { let since = Date.now(); try { since = Number(readFileSync(FAIL, "utf8")) || since; } catch { try { writeFileSync(FAIL, String(since)); } catch {} } if (Date.now() - since < 2 * 3600_000) payoutErr = ""; }
  const { email, pass } = await osCredentials();
  const db = createClient(url, anon, { auth: { persistSession: false } });
  const { error: le } = await db.auth.signInWithPassword({ email, password: pass });
  if (le) {
    const bad = le.status === 400 || /invalid login|invalid credentials/i.test(le.message || "");
    if (!bad) throw new Error("Hyrja në ROY OS dështoi përkohësisht (rrjeti?): " + (le.message || "") + ". Do provohet sërish.");
    try { execFileSync("security", ["delete-generic-password", "-a", "email", "-s", KEYCHAIN], { stdio: "ignore" }); } catch {}
    throw new Error("Hyrja në ROY OS dështoi (email/fjalëkalim). Nisni sërish për t'i shkruar.");
  }
  const { data: orgId } = await db.rpc("bootstrap_org"); if (!orgId) throw new Error("Nuk u gjet organizata.");
  // Second Telegram chat for AI messages. The owner creates a group, adds the bot and writes /ai there; the sync links it once.
  let aiChat = null;
  try { const { data: st } = await db.from("organization_settings").select("telegram_ai_chat").eq("org_id", orgId).maybeSingle(); aiChat = st?.telegram_ai_chat || null; } catch {}
  if (!aiChat && !DRY) { try { aiChat = await linkAiChat(); } catch {} }
  // Separate Telegram group for NEW ORDERS (own notification sound on the phone). Linked by writing /porosi in that group
  // (the ROY AI bot on GitHub saves it). Not linked yet: new orders go to the work chat, with sound.
  let ordersChat = null; try { const { data: oc } = await db.from("notifications").select("body").eq("org_id", orgId).like("dedupe_key", "tgchat:orders:%").order("created_at", { ascending: false }).limit(1); ordersChat = oc?.[0]?.body?.trim() || null; } catch {}
  // Orders from royjewelry.org: one Telegram card each in the orders group (with sound), once. Only open ones from the last 2 days.
  if (!DRY) { try {
    const since = new Date(Date.now() - 2 * 86400_000).toISOString();
    const { data: wo } = await db.from("notifications").select("id,title,body,created_at").eq("org_id", orgId).eq("kind", "web_order").is("resolved_at", null).gte("created_at", since).order("created_at", { ascending: true }).limit(20);
    for (const w of wo ?? []) {
      const key = `tgweb:${w.id}`;
      const { data: fresh } = await db.rpc("bring_notify", { p_org: orgId, p_key: key, p_title: `Porosia nga faqja u dërgua në Telegram`, p_body: String(w.title ?? ""), p_sev: "info" });
      if (!fresh) continue;
      try { await db.from("notifications").update({ read_at: new Date().toISOString() }).eq("org_id", orgId).eq("dedupe_key", key); } catch {}
      const card = `🛍️ <b>Porosi e re nga faqja</b> · royjewelry.org\n\n${esc(String(w.body ?? w.title ?? "")).trim()}\n\n👉 Telefonojeni klientin, konfirmojeni dhe regjistrojeni në BringPlus.`;
      const extra = { reply_markup: { inline_keyboard: [[{ text: "📋 Hap te ROY OS", url: "https://roy-jewelry-os.vercel.app/web-orders" }]] } };
      if (!(await tgSend(card, ordersChat || undefined, true, false, extra))) await tgSend(card, ordersChat || undefined, true);
      await pause(1100);
    }
  } catch (e) { console.log("Kujdes: porositë nga faqja: " + e.message); } }
  // Tax rate for "how much to declare" on each delivered order (Kontabiliteti settings; Kosovo trade = 3%).
  let taxRate = 3, taxStart = null; try { const { data: tx } = await db.from("organization_settings").select("tax_rate,tax_registered_on").eq("org_id", orgId).maybeSingle(); if (tx?.tax_rate != null) taxRate = Number(tx.tax_rate); taxStart = tx?.tax_registered_on ?? null; } catch {}
  // orders placed before the start date are never declared (owner's choice), even if delivered later
  const beforeStart = (p) => !!(taxStart && p.created && p.created.toISOString().slice(0, 10) < taxStart);
  const eurTxt = (v) => Number(v).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
  const tgAI = (text) => tgSend(text, aiChat || undefined);
  async function linkAiChat() {
    const token = kc("tg_token"), ops = kc("tg_chat"); if (!token) return null;
    const u = await fetch(`https://api.telegram.org/bot${token}/getUpdates?allowed_updates=${encodeURIComponent('["message","channel_post"]')}`).then((r) => r.json()).catch(() => null);
    const hit = (u?.result ?? []).map((x) => x.message || x.channel_post).filter((m) => m && /^\/ai(@\w+)?\b/i.test(m.text || "") && String(m.chat?.id) !== String(ops)).pop();
    if (!hit) return null;
    const chat = String(hit.chat.id);
    const { error } = await db.rpc("set_telegram_ai_chat", { p_org: orgId, p_chat: chat }); if (error) return null;
    await tgSend("✅ Ky chat u lidh si kanali i AI i ROY JEWELRY OS.\nKëtu vijnë: plani i marketingut çdo të hënë (Instagram, Facebook, TikTok, buxheti), krahasimi i muajve më 1 të muajit dhe idetë e AI.", chat);
    await tgSend("ℹ️ Mesazhet e AI tani shkojnë në chatin e ri. Këtu mbeten porositë, dërgesat, komentet dhe përmbledhja e mbrëmjes.");
    return chat;
  }
  const since = val("--since") ? toDate(val("--since")) : new Date(Date.now() - 3 * 864e5);
  const { data: prods } = await db.from("products").select("name,product_variants(id,archived)").eq("org_id", orgId).eq("archived", false).limit(2000);
  // BringPlus product texts vary ("Unaza me dy zemra", "Unaze Bow 7", "Unaze bow - masa 8", "Unaze set 2x red"). Match them to the
  // real products: saved aliases first (ROY OS → Stoku → Emrat nga BringPlus), then the same name ignoring case/accents, sizes,
  // "me kuti …" and notes after " - ", then "2x …". Unknown texts never create new products any more: the order is kept,
  // stock is not touched, and the owner is told once so he can link the name.
  const normName = (t) => String(t ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\bunaza\b/g, "unaze").replace(/\s+/g, " ").trim();
  const baseName = (t) => normName(t).replace(/\s+-\s+.*$/, "").replace(/\bmasa\s*\d+\b/g, "").replace(/\bme kuti\b.*$/, "").replace(/\s+\d{1,2}$/, "").replace(/\s+/g, " ").trim();
  const byName = new Map(), productVariant = new Map();
  for (const p of prods ?? []) { const v = (p.product_variants ?? []).find((x) => !x.archived); if (v) { byName.set(normName(p.name), v.id); productVariant.set(p.id, v.id); } }
  const aliases = new Map();
  try { const { data: al } = await db.from("product_aliases").select("alias,product_id,qty").eq("org_id", orgId); for (const a of al ?? []) aliases.set(normName(a.alias), { variant: a.product_id ? productVariant.get(a.product_id) ?? null : null, qty: a.qty || 1, known: true }); } catch {}
  const resolveProduct = (text, depth = 0) => {
    const n = normName(text), b = baseName(text);
    const al = aliases.get(n) ?? aliases.get(b); if (al) return al;
    const v = byName.get(n) ?? byName.get(b); if (v) return { variant: v, qty: 1, known: true };
    const m = n.match(/^(\d)\s*x\s+(.+)$/) ?? n.match(/^(.+?)\s+(?:set\s+)?(\d)\s*x$/);
    if (m && depth === 0) { const [k, rest] = /^\d/.test(m[1]) ? [Number(m[1]), m[2]] : [Number(m[2]), m[1].replace(/\bset\b/, "").trim()]; const r = resolveProduct(rest, 1); if (r?.variant) return { ...r, qty: r.qty * k }; }
    return null;
  };
  const unknownNames = new Map();
  const out = { created: 0, updated: 0, skipped: 0, failed: [] }; const createdNow = new Set(); const seenAt = new Map(), prevStatus = new Map();
  async function returnOrder(orderId, status) {
    if (!["shipped", "delivered"].includes(status)) {
      const { error } = await db.rpc("set_order_status", { p_order: orderId, p_to: "shipped", p_note: "BringPlus" });
      if (error) return error.message;
    }
    const { data: items, error: ie } = await db.from("order_items").select("id,shipped_qty,returned_qty").eq("order_id", orderId);
    if (ie) return ie.message;
    let done = 0;
    for (const it of items ?? []) {
      const qty = (it.shipped_qty ?? 0) - (it.returned_qty ?? 0); if (qty <= 0) continue;
      const { error } = await db.rpc("receive_return", { p_item: it.id, p_qty: qty, p_sellable: true });
      if (error) return error.message; done++;
    }
    if (!done) { const { error } = await db.rpc("set_order_status", { p_order: orderId, p_to: "returned", p_note: "BringPlus: E kthyer" }); if (error) return error.message; }
    return null;
  }
  // BringPlus status + the time BringPlus set it (falls back to the older 2-argument function if the database isn't updated yet).
  async function setBring(orderId, p) {
    if (!globalThis.__noBSAt) {
      const r = await db.rpc("bring_set_status", { p_order: orderId, p_status: p.status, p_at: p.statusDate ? new Date(p.statusDate).toISOString() : null });
      if (!r.error || !/function|p_at|schema cache/i.test(r.error.message)) return r;
      globalThis.__noBSAt = true;
    }
    return db.rpc("bring_set_status", { p_order: orderId, p_status: p.status });
  }
  for (const p of parcels) {
    const flow = FLOW[p.status]; const key = `bring:${p.id}`;
    const sel = (cols) => db.from("orders").select(cols).eq("org_id", orgId).or(`idempotency_key.eq.${key},tracking_number.eq.${p.id}`).limit(1).maybeSingle();
    let { data: ex, error: xe } = globalThis.__noBS ? await sel("id,status") : await sel(globalThis.__noBSAt ? "id,status,bring_status" : "id,status,bring_status,bring_status_at");
    if (xe && /bring_status_at/.test(xe.message)) { globalThis.__noBSAt = true; ({ data: ex, error: xe } = await sel("id,status,bring_status")); }
    if (xe && /bring_status/.test(xe.message)) { globalThis.__noBS = true; ({ data: ex } = await sel("id,status")); }
    // BringPlus shows no date for final statuses (dorëzuar, kthyer, refuzim...), so the time we first SEE a status is what counts.
    if (ex && p.status) { const changed = !!ex.bring_status && ex.bring_status !== p.status; prevStatus.set(p.id, ex.bring_status ?? null);
      seenAt.set(p.id, changed ? new Date() : (ex.bring_status_at ? new Date(ex.bring_status_at) : null)); }
    if (ex && !DRY && !globalThis.__noBS && p.status && (ex.bring_status !== p.status || (!globalThis.__noBSAt && !ex.bring_status_at))) {
      const { error: be } = await setBring(ex.id, p);
      if (be && !globalThis.__bsWarn) { globalThis.__bsWarn = true; console.log("Kujdes: statusi i BringPlus nuk u ruajt: " + be.message); }
    }
    // Returned in BringPlus ("E kthyer"): mark the order returned in ROY OS and put the items back in stock,
    // so it stops counting as a sale. Uses the app's own return function (same as the "Kthim" button).
    if (ex && p.status === "E kthyer" && !["returned", "partially_returned", "cancelled"].includes(ex.status)) {
      console.log(`${DRY ? "[prova] " : ""}~ ${p.id} -> returned (E kthyer)`);
      if (!DRY) { const err = await returnOrder(ex.id, ex.status); if (err) out.failed.push([p.id, "kthimi: " + err]); else out.updated++; }
    }
    if (!flow) { out.skipped++; continue; }
    let id = ex?.id, status = ex?.status;
    // Keep "Realizuar sot" in step with BringPlus: a delivery dated today counts as today's, an older one is history.
    if (ex && ex.status === "delivered" && !DRY && p.statusDate && p.statusDate >= new Date(Date.now() - 2 * 864e5) && ((d) => d ? new Date(d).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" }) : "")(p.statusDate) === new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" })) {
      const dk = (d) => d ? new Date(d).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" }) : "";
      const { error: me } = await db.rpc("bring_mark_delivered", { p_order: ex.id, p_real: dk(p.statusDate) === dk(new Date()) });
      if (me && !globalThis.__mdWarn) { globalThis.__mdWarn = true; console.log("Kujdes: realizimi i sotëm nuk u shënua: " + me.message); }
    }
    if (!ex) {
      if (p.created && p.created < since) { out.skipped++; continue; }
      if (!p.name || !p.phone) { out.failed.push([p.id, "mungon emri ose telefoni"]); continue; }
      const match = resolveProduct(p.product); const variant = match?.variant ?? null, qty = match?.variant ? match.qty : 1;
      console.log(`${DRY ? "[prova] " : ""}+ ${p.id}  ${p.name}  ${p.country}  ${p.total}€  ${p.product}${variant ? (qty > 1 ? ` (${qty} copë)` : "") : match ? " (pa stok)" : " (emër i panjohur — stoku nuk zbritet)"}  [${p.status}]`);
      if (!match) unknownNames.set(normName(p.product), p.product.trim());
      if (DRY) { out.created++; createdNow.add(p.id); continue; }
      const { data, error } = await db.rpc("create_order", { p_org: orgId, p_order: { customer_name: p.name, phone: p.phone || "-", address: p.address || "-", city: p.city || "-", country: p.country, channel: "manual", status: "confirmed", courier: "BringPlus", tracking_number: p.id, courier_cost: p.cost, shipping_price: Math.min(p.cost, p.total), idempotency_key: key },
        p_items: [variant ? { variant_id: variant, quantity: qty, unit_price: Math.round((Math.max(0, p.total - p.cost) / qty) * 100) / 100 } : { product_name: p.product, quantity: 1, unit_price: Math.round(Math.max(0, p.total - p.cost) * 100) / 100 }] });
      if (error) { out.failed.push([p.id, error.message]); continue; } id = data; status = "confirmed"; if (!globalThis.__noBS) await setBring(id, p); out.created++; createdNow.add(p.id);
    }
    // move the order forward to match BringPlus (never backwards)
    for (const to of flow) {
      const rank = { confirmed: 0, processing: 0, packed: 0, shipped: 1, delivered: 2 }; if ((rank[status] ?? 9) >= rank[to]) continue;
      // A delivery counts as "today" on the Dashboard only when BringPlus dates it today; catch-up of older parcels is history.
      const dayKey = (d) => d ? new Date(d).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" }) : "";
      const note = to === "delivered" && p.statusDate && dayKey(p.statusDate) !== dayKey(new Date()) ? "BringPlus (histori)" : "BringPlus";
      console.log(`${DRY ? "[prova] " : ""}~ ${p.id} -> ${to}`); if (DRY) { out.updated++; status = to; continue; }
      const { error } = await db.rpc("set_order_status", { p_order: id, p_to: to, p_note: note });
      if (error) { out.failed.push([p.id, error.message]); break; } status = to; out.updated++;
    }
  }
  // Parcels deleted in BringPlus: orders that came from BringPlus but are no longer in its list are cancelled here too (only if still unshipped).
  const present = new Set(parcels.map((p) => p.id)); const removedNotes = [];
  if (parcels.length >= 10) {
    const { data: mine } = await db.from("orders").select("id,status,tracking_number,idempotency_key,customer_name").eq("org_id", orgId).like("idempotency_key", "bring%").limit(5000);
    const gone = (mine ?? []).filter((o) => !["returned", "partially_returned"].includes(o.status) && !present.has(String(o.tracking_number ?? o.idempotency_key.replace(/^bringx?:/, ""))));
    if (gone.length > 3) removedNotes.push(["bring:many-gone", "BringPlus: shumë dërgesa mungojnë", `${gone.length} porosi nuk gjenden më te BringPlus. Nuk i fshij vetë (siguri). Kontrolloni listën.`, "warning"]);
    else for (const o of gone) {
      const id = String(o.tracking_number ?? o.idempotency_key.replace(/^bringx?:/, ""));
      const canCancel = ["confirmed", "pending_confirmation", "processing", "packed", "draft", "cancelled"].includes(o.status);
      console.log(`${DRY ? "[prova] " : ""}- ${id} ${o.customer_name}: fshirë te BringPlus${canCancel ? " -> fshihet edhe këtu" : " (e dërguar/dorëzuar, nuk fshihet vetë)"}`);
      if (canCancel && !DRY) { const { error } = await db.rpc("bring_delete_order", { p_order: o.id }); if (error) { out.failed.push([id, "fshirja: " + error.message]); continue; } out.updated++; }
      removedNotes.push([`bring:${id}:deleted`, `Fshirë te BringPlus: ${id} · ${o.customer_name}`, canCancel ? "Porosia u fshi edhe te ROY OS (stoku u lirua)." : `Porosia është "${o.status}" te ROY OS, prandaj nuk u fshi vetë. Kontrolloni.`, "warning", ...(canCancel ? [{ skip: true }] : [])]);
    }
  }
  // Alerts: courier comments and problem statuses become notifications (bell + Njoftimet page). Each message is sent once.
  const DONE = new Set(["E dorëzuar", "E likuiduar", "Gati për likuidim"]);
  const hash = (t) => createHash("md5").update(t).digest("hex").slice(0, 10);
  let alerts = 0; const toPhone = [], routine = [];
  async function emit(p, [k, title, body, sev, ph]) {
    if (DRY) { console.log(`[prova] ! ${title} — ${body}`); return; }
    const { data: fresh, error } = await db.rpc("bring_notify", { p_org: orgId, p_key: k, p_title: title, p_body: body, p_sev: sev });
    if (error) { out.failed.push([p.id, "njoftimi: " + error.message]); return; }
    if (fresh) { alerts++; if (ph?.skip) return true; if (!ph) toPhone.push({ t: `🔔 <b>${esc(title)}</b>\n${esc(body)}` }); else if (ph.raw) toPhone.push({ t: ph.raw }); return true; }
    return false;
  }
  // All new alerts of one parcel in this run go out as ONE message: what happened, who, what, phone, parcel number.
  function parcelCard(p, got) {
    got.sort((a, b) => a.o - b.o);
    const where = [cap(p.city), p.country && !/kosov/i.test(p.country) ? p.country : ""].filter(Boolean).join(", ");
    const lines = [`${got[0].i} <b>${esc(got.map((g) => g.l).join(" · "))}</b>`, "",
      `👤 ${esc(cap(p.name) || "—")}${where ? ` · ${esc(where)}` : ""}`,
      ...(p.product ? [`💍 ${esc(first(p.product))}${p.total != null ? ` · ${esc(eurTxt(p.total))}` : ""}`] : []),
      ...got.flatMap((g) => (g.x ?? []).map(esc)),
      ...(got.some((g) => g.tel) && p.phone ? [`📞 ${esc(p.phone)}`] : []),
      `📦 Nr. ${esc(p.id)}`];
    return lines.join("\n");
  }
  async function emitAll(p, items) {
    const got = []; for (const it of items) if ((await emit(p, it)) && it[4] && !it[4].raw) got.push(it[4]);
    if (!got.length) return;
    // only "new order" / ordinary status change: goes into one grouped, silent message
    const isNew = got.find((g) => g.o === 5);
    if (isNew && got.every((g) => g.o >= 5)) { toPhone.push({ t: parcelCard(p, [isNew]), chat: ordersChat }); return; } // new order: own chat, with sound
    if (got.every((g) => g.o >= 5)) return; // ordinary status change: not sent to the phone
    toPhone.push({ t: parcelCard(p, got), silent: got.every((g) => g.o >= 4), p, find: got.some((g) => g.tel) }); // delivered: silent; problems: with sound (+ button to the customer's chat)
  }
  for (const p of parcels) {
    const who = `${p.id} · ${cap(p.name)}${p.city ? ", " + cap(p.city) : ""}`;
    const items = [];
    const at = p.statusDate ?? seenAt.get(p.id) ?? null;
    const recent = !!at && at >= since;
    if (createdNow.has(p.id)) items.push([`bring:${p.id}:new`, `Porosi e re: ${who}`, `${p.product} · ${p.total}€ · ${p.country}. U regjistrua te ROY OS.`, "info", { o: 5, i: "🆕", l: "Porosi e re" }]);
    // delivered: BringPlus' own delivery date if it shows one, else the moment we saw the parcel become delivered
    const prev = prevStatus.get(p.id);
    const deliveredRecent = p.deliveredDate ? p.deliveredDate >= since : recent && (p.status === "E dorëzuar" || (prev != null && !DONE.has(prev)));
    if (DONE.has(p.status) && deliveredRecent) items.push([`bring:${p.id}:s:dorezuar`, `Dorëzuar: ${who}`, `${p.product} · ${p.total}€ u dorëzua te klienti.\n${beforeStart(p) ? `🧾 Porosi e bërë para ${taxStart.split("-").reverse().join(".")}: nuk llogaritet.` : `🧾 Për deklarim: ${eurTxt(p.total)} (me postën, si në kupon) · tatimi ${taxRate}% ≈ ${eurTxt(Math.round(p.total * taxRate) / 100)}. Mos harro kuponin fiskal.`}`, "info",
      { o: 4, i: "✅", l: "U dorëzua", x: [beforeStart(p) ? `🧾 Porosi para ${taxStart.split("-").reverse().join(".")} – nuk hyn në tatime.` : `🧾 Kupon fiskal: ${eurTxt(p.total)} · tatimi ${taxRate}% ≈ ${eurTxt(Math.round(p.total * taxRate) / 100)}`] }]);
    if (recent && /refuzuar/i.test(p.status)) items.push([`bring:${p.id}:s:refuzuar`, `Refuzuar: ${who}`, `Statusi: "${p.status}". ${p.product} · ${p.total}€. Telefoni: ${p.phone || "—"}.`, "critical", { o: 1, i: "❌", l: "U refuzua", tel: true, x: /^e refuzuar$/i.test(p.status) ? [] : [`Statusi: ${p.status}`] }]);
    if (recent && p.status === "E kthyer") items.push([`bring:${p.id}:s:kthyer`, `Kthyer: ${who}`, "Dërgesa u kthye te ju sipas BringPlus. Kontrolloni porosinë.", "critical", { o: 2, i: "↩️", l: "U kthye te ju", x: ["👉 Kontrolloni produktin kur t’ju vijë."] }]);
    // Every other BringPlus status change (në magazinë/depo, në shpërndarje, pickup, gati për likuidim, e likuiduar, ...):
    // before, only new/delivered/refused/returned/problematic were sent. Now any change of status is sent once.
    const SPECIFIC = /^(E dorëzuar|E kthyer|Problematike|Për refuzim)$|refuzuar/i;
    const PAID = /likuid/i; // liquidated / ready for liquidation: no phone messages (owner asked)
    if (!p.status) continue; // status not read (page half-loaded): never alert on a guess
    if (prev != null && p.status && prev !== p.status && !SPECIFIC.test(p.status) && !PAID.test(p.status))
      items.push([`bring:${p.id}:chg:${p.status}`, `${p.status}: ${who}`, `Statusi në BringPlus ndryshoi: "${prev}" → "${p.status}". ${p.product} · ${p.total}€.`, "info", { o: 6, i: STATUS_ICON(p.status), l: p.status, x: [`🔄 ${prev} → ${p.status}`] }]);
    if (DONE.has(p.status)) {
      // courier comments on delivered parcels were ignored before
      if (p.comment && !PAID.test(p.status) && !DONE.has(prev)) items.push([`bring:${p.id}:c:${hash(p.comment)}`, `BringPlus: ${who}`, p.comment, "warning", { o: 7, i: "💬", l: "Koment nga postieri", tel: true, x: [`🗨️ “${first(p.comment)}”`] }]);
      await emitAll(p, items); continue;
    }
    if (p.comment) items.push([`bring:${p.id}:c:${hash(p.comment)}`, `BringPlus: ${who}`, p.comment, "warning", { o: 7, i: "💬", l: "Koment nga postieri", tel: true, x: [`🗨️ “${first(p.comment)}”`] }]);
    if (p.status === "Problematike" || p.status === "Për refuzim") items.push([`bring:${p.id}:s:${p.status}`, `${p.status}: ${who}`, `Statusi në BringPlus është "${p.status}". Telefoni i klientit: ${p.phone || "—"}.`, "warning",
      { o: 3, i: "⚠️", l: p.status, tel: true, x: [p.status === "Për refuzim" ? "👉 Shënuar për refuzim – telefonojeni klientin sa më shpejt." : "👉 Ka problem me dërgesën – kontaktoni klientin."] }]);
    await emitAll(p, items);
  }
  // Payouts: tell the owner when a payout is created and when its status changes (e.g. "Pranuar nga shitësi" = money received).
  if (payoutErr) await emit({ id: "payout-read" }, [`payout-read-fail:${new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" })}`, "Pagesat e BringPlus nuk po lexohen", `Sinkronizimi nuk arriti të lexojë faqen e pagesave: ${payoutErr}`, "warning"]);
  for (const q of payouts) {
    // a missing date no longer hides the payout (before: no date -> no notification at all)
    const fresh = !q.createdAt || q.createdAt >= addDaysLocal(new Date(), -10); if (!fresh) continue;
    const sum = `${q.amount}${q.parcels ? " · " + q.parcels : ""}${q.period ? " · " + q.period : ""}`;
    const card = `💶 <b>${/pranuar/i.test(q.status) ? "Pagesa u pranua" : "Pagesë nga BringPlus"}</b>\n\n💰 ${esc(q.amount)}${q.parcels ? `\n📦 ${esc(q.parcels)}` : ""}${q.period ? `\n🗓 ${esc(q.period)}` : ""}\n📌 ${esc(q.status)}\n🧾 Nr. ${esc(q.id)}`;
    const msg = /pranuar/i.test(q.status) ? [`payout:${q.id}:${q.status}`, `Pagesa ${q.id} u pranua`, `${sum}. Statusi: ${q.status}.`, "info", { raw: card }]
      : [`payout:${q.id}:${q.status}`, `Pagesë nga BringPlus (${q.id}): ${q.status}`, `${sum}.`, "info", { raw: card }];
    await emit({ id: "payout" + q.id }, msg);
  }
  for (const [k, name] of unknownNames) removedNotes.push([`bring:unknown-product:${hash(k)}`, `Produkt i panjohur nga BringPlus: "${name}"`, "Porosia u regjistrua, por stoku nuk u zbrit sepse ky emër nuk lidhet me asnjë produkt. Lidheni një herë te ROY OS → Stoku → Emrat nga BringPlus dhe herët e tjera zbritet vetë.", "warning", { skip: true }]);
  for (const n of removedNotes) await emit({ id: n[0] }, n);
  // Old info messages (new order, delivered…) count as read after 2 days, so the bell only shows what still matters.
  if (!DRY) { try { await db.from("notifications").update({ read_at: new Date().toISOString() }).eq("org_id", orgId).eq("severity", "info").is("read_at", null).lt("created_at", new Date(Date.now() - 2 * 864e5).toISOString()); } catch {} }
  // Courier warnings older than 3 days are history (the parcel has moved on): count them as read so the bell stays meaningful.
  if (!DRY) { try { await db.from("notifications").update({ read_at: new Date().toISOString() }).eq("org_id", orgId).eq("kind", "courier").is("read_at", null).lt("created_at", new Date(Date.now() - 3 * 864e5).toISOString()); } catch {} }
  // Evening summary on Telegram, once a day: the first sync (GitHub or Mac) after SUMMARY_HOUR sends it.
  const SUMMARY_HOUR = 21;
  const berlinHour = Number(new Date().toLocaleString("en-GB", { hour: "2-digit", hour12: false, timeZone: "Europe/Berlin" }));
  let testKey = ""; try { testKey = readFileSync(new URL("../summary-test.txt", import.meta.url), "utf8").trim().slice(0, 40); } catch {}
  if (!DRY && (berlinHour >= SUMMARY_HOUR || testKey)) {
    try { await dailySummary(testKey && berlinHour < SUMMARY_HOUR ? testKey : ""); } catch (e) { console.log("Kujdes: përmbledhja e ditës dështoi: " + e.message); }
  }
  // Morning to-do list on Telegram, once a day from 09:00: whom to call today and what is on the way.
  if (!DRY && berlinHour >= 9 && berlinHour <= 12) { try { await morningList(); } catch (e) { console.log("Kujdes: lista e mëngjesit dështoi: " + e.message); } }
  // Telegram bot profile texts, set once.
  if (!DRY) { try { const { data: bp } = await db.from("notifications").select("id").eq("org_id", orgId).eq("dedupe_key", "botprofile:v1").limit(1); if (!bp?.length && (await botProfile())) await db.rpc("bring_notify", { p_org: orgId, p_key: "botprofile:v1", p_title: "Profili i botit në Telegram u përditësua", p_body: "U vendos përshkrimi i botit Roy Jewelry.", p_sev: "info" }); } catch {} }
  async function morningList() {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
    const { data: done } = await db.from("notifications").select("id").eq("org_id", orgId).eq("dedupe_key", `morning:${today}`).limit(1);
    if (done?.length) return;
    const call = parcels.filter((p) => p.status === "Problematike" || p.status === "Për refuzim" || (p.status === "Në shpërndarje" && p.comment));
    const n = (st) => parcels.filter((p) => p.status === st).length;
    const row = (p) => `• <b>${esc(cap(p.name) || "—")}</b>${p.city ? ` · ${esc(cap(p.city))}` : ""} — ${esc(p.status)}${p.phone ? `\n   📞 ${esc(p.phone)}` : ""}${p.comment ? `\n   🗨️ ${esc(first(p.comment))}` : ""}`;
    const pend = payouts.filter((q) => q.status && !/pranuar/i.test(q.status));
    const label = new Date().toLocaleDateString("sq-AL", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Berlin" });
    const text = [`☀️ <b>Mirëmëngjes! Lista e sotme · ${esc(label)}</b>`, "",
      call.length ? `📞 <b>Për t’u telefonuar (${call.length})</b>\n${call.slice(0, 20).map(row).join("\n")}${call.length > 20 ? `\n… edhe ${call.length - 20} te ROY OS` : ""}` : "📞 Sot nuk keni klientë për t’u telefonuar ✅",
      "", `🚚 Në shpërndarje: ${n("Në shpërndarje")}`, `🏬 Në magazinë: ${n("Në magazinë")}`, `📝 Të regjistruara: ${n("E regjistruar")}`,
      ...(pend.length ? ["", `💶 Pagesa në pritje: ${pend.map((q) => `${esc(q.amount)} (${esc(q.status)})`).join(", ")}`] : [])].join("\n");
    const plain = text.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const { data: isNew, error } = await db.rpc("bring_notify", { p_org: orgId, p_key: `morning:${today}`, p_title: `Lista e mëngjesit · ${label}`, p_body: plain.slice(0, 1500), p_sev: "info" });
    if (error) throw new Error(error.message);
    if (isNew) { await tgSend(text, undefined, true); console.log("Përmbledhja: lista e mëngjesit u dërgua."); }
  }
  // Weekly AI advice: every Monday after 08:00, once a week. The AI runs inside ROY OS (Vercel holds the Gemini key);
  // the sync only asks for it with the owner's own session and forwards it to Telegram.
  let weeklyTest = ""; try { weeklyTest = readFileSync(new URL("../weekly-test.txt", import.meta.url), "utf8").trim().slice(0, 40); } catch {}
  const berlinDow = new Date().toLocaleDateString("en-GB", { weekday: "short", timeZone: "Europe/Berlin" });
  if (!DRY && ((berlinDow === "Mon" && berlinHour >= 8) || (weeklyTest && aiChat))) { // a test waits until the AI chat is linked
    try { await weeklyAdvice(berlinDow === "Mon" && berlinHour >= 8 ? "" : weeklyTest); } catch (e) { console.log("Kujdes: këshilla e javës dështoi: " + e.message); }
  }
  // Monthly AI comparison: on the 1st after 09:00, the month that just ended vs the one before (once). AI runs inside ROY OS.
  let monthlyTest = ""; try { monthlyTest = readFileSync(new URL("../monthly-test.txt", import.meta.url), "utf8").trim().slice(0, 40); } catch {}
  const berlinDay = Number(new Date().toLocaleDateString("en-GB", { day: "numeric", timeZone: "Europe/Berlin" }));
  if (!DRY && ((berlinDay === 1 && berlinHour >= 9) || monthlyTest)) {
    try { await monthlyCompare(berlinDay === 1 && berlinHour >= 9 ? "" : monthlyTest); } catch (e) { console.log("Kujdes: krahasimi i muajve dështoi: " + e.message); }
  }
  async function monthlyCompare(test) {
    const [y, m] = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" }).split("-").map(Number);
    const ymOf = (yy, mm) => { const d = new Date(Date.UTC(yy, mm - 1, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };
    // real run: last month vs the month before it; test: this month so far vs the same days of last month
    const month = test ? ymOf(y, m) : ymOf(y, m - 1), vs = test ? ymOf(y, m - 1) : ymOf(y, m - 2);
    const key = test ? `monthly-test:${test}` : `monthly:${month}`;
    const { data: done } = await db.from("notifications").select("id").eq("org_id", orgId).eq("dedupe_key", key).limit(1);
    if (done?.length) return;
    const { data: { session } } = await db.auth.getSession(); if (!session) throw new Error("pa sesion");
    const app = (CLOUD?.app || process.env.ROY_APP_URL || "https://roy-jewelry-os.vercel.app").replace(/\/$/, "");
    const r = await fetch(`${app}/api/ai/months`, { method: "POST", headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ month, vs }), signal: AbortSignal.timeout(70_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.text) throw new Error(j.error || `HTTP ${r.status}`);
    const title = `Krahasimi i muajve${test ? " (provë)" : ""}: ${j.a?.period ?? month} vs ${j.b?.period ?? vs}`;
    const { data: isNew, error } = await db.rpc("bring_notify", { p_org: orgId, p_key: key, p_title: title, p_body: String(j.text).slice(0, 1500), p_sev: "info" });
    if (error) throw new Error(error.message);
    if (isNew) { await tgAI(`📊 ${title}\n\n${j.text}`); console.log("Përmbledhja: krahasimi i muajve u dërgua."); }
  }
  async function weeklyAdvice(test) {
    const monday = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
    const key = test ? `weekly-test:${test}` : `weekly:${monday}`;
    const { data: done } = await db.from("notifications").select("id").eq("org_id", orgId).eq("dedupe_key", key).limit(1);
    if (done?.length) return; // already sent this week (or this test)
    const { data: { session } } = await db.auth.getSession(); if (!session) throw new Error("pa sesion");
    const app = (CLOUD?.app || process.env.ROY_APP_URL || "https://roy-jewelry-os.vercel.app").replace(/\/$/, "");
    const r = await fetch(`${app}/api/ai/weekly`, { method: "POST", headers: { Authorization: `Bearer ${session.access_token}` }, signal: AbortSignal.timeout(70_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.text) throw new Error(j.error || `HTTP ${r.status}`);
    const label = new Date().toLocaleDateString("sq-AL", { day: "numeric", month: "long", timeZone: "Europe/Berlin" });
    const title = `Plani i marketingut të javës${test ? " (provë)" : ""} · ${label}`;
    const { data: isNew, error } = await db.rpc("bring_notify", { p_org: orgId, p_key: key, p_title: title, p_body: String(j.text).slice(0, 1500), p_sev: "info" });
    if (error) throw new Error(error.message);
    if (isNew) { await tgAI(`🧠 ${title}\n\n${j.text}`); console.log("Përmbledhja: këshilla e javës u dërgua."); }
  }
  // Running total of the current quarter for the evening summary (same numbers as ROY OS → Kontabiliteti).
  async function taxLines() {
    try {
      const { data: { session } } = await db.auth.getSession(); if (!session) return [];
      const app = (CLOUD?.app || process.env.ROY_APP_URL || "https://roy-jewelry-os.vercel.app").replace(/\/$/, "");
      const r = await fetch(`${app}/api/accounting/summary`, { headers: { Authorization: `Bearer ${session.access_token}` }, signal: AbortSignal.timeout(60_000) });
      const t = r.ok ? await r.json() : null; if (!t?.quarters?.length) return [];
      const m = Number(new Date().toLocaleDateString("en-GB", { month: "numeric", timeZone: "Europe/Berlin" })); const q = t.quarters.find((x) => x.q === Math.ceil(m / 3)); if (!q) return [];
      const d = q.deadline.split("-").reverse().join(".");
      return ["", `🧾 Tatimet TM${q.q} deri sot: për deklarim ${eurTxt(q.base)} → tatimi ${eurTxt(q.tax)} + pensioni ${eurTxt(q.pension)} = ${eurTxt(q.totalDue)} (vlerësim, afati ${d})`];
    } catch { return []; }
  }
  // Daily self-check of the data: everything that would make stock, profit or taxes wrong, in plain words.
  async function healthLines() {
    const issues = [];
    try {
      const since = new Date(Date.now() - 30 * 864e5);
      const unknown = new Set(parcels.filter((p) => p.created && p.created >= since && !resolveProduct(p.product)).map((p) => p.product.trim()));
      if (unknown.size) issues.push(`${unknown.size} emra produktesh nga BringPlus s’njihen (stoku s’zbritet): ${[...unknown].slice(0, 3).join(", ")}${unknown.size > 3 ? "…" : ""} → ROY OS → Stoku`);
      const { data: pr } = await db.from("products").select("name,purchase_price,selling_price").eq("org_id", orgId).eq("archived", false);
      const noCost = (pr ?? []).filter((x) => !Number(x.purchase_price)), noPrice = (pr ?? []).filter((x) => !Number(x.selling_price));
      if (noCost.length) issues.push(`${noCost.length} produkte pa çmim blerjeje (fitimi del më i lartë se realiteti): ${noCost.slice(0, 3).map((x) => x.name).join(", ")}${noCost.length > 3 ? "…" : ""}`);
      if (noPrice.length) issues.push(`${noPrice.length} produkte pa çmim shitjeje: ${noPrice.map((x) => x.name).join(", ")}`);
      const { count: zero } = await db.from("orders").select("id", { count: "exact", head: true }).eq("org_id", orgId).eq("total", 0).neq("status", "cancelled").gte("created_at", since.toISOString());
      if (zero) issues.push(`${zero} porosi me shumë 0 € (nuk hyjnë në të ardhura/tatime) — kontrolloni te Porositë`);
      const { data: neg } = await db.from("inventory_balances").select("on_hand,reserved").eq("org_id", orgId).or("on_hand.lt.0,available.lt.0");
      if ((neg ?? []).length) issues.push(`${neg.length} produkte me stok negativ — numërojini te Stoku`);
    } catch (e) { issues.push("kontrolli nuk u krye: " + String(e.message ?? e).slice(0, 80)); }
    return ["", issues.length ? `🩺 Kontrolli i sistemit: ${issues.length} gjëra për t’u rregulluar te ROY OS (Stoku / Produktet)` : "🩺 Kontrolli i sistemit: gjithçka në rregull ✅"];
  }
  async function dailySummary(test) {
    const berlinDay = (d) => new Date(d).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
    const localDay = (d) => d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : ""; // BringPlus dates (no time)
    const today = berlinDay(new Date());
    const money = (v) => v.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
    const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
    const since30h = new Date(Date.now() - 30 * 3600e3).toISOString();
    // new parcels registered today in BringPlus
    const fresh = parcels.filter((p) => localDay(p.created) === today);
    // delivered today, counted exactly like the Dashboard card "Të dorëzuara sot"
    const { data: dl } = await db.from("order_status_history").select("order_id,note,created_at,orders!inner(total,status)").eq("org_id", orgId).eq("to_status", "delivered").gte("created_at", since30h).limit(2000);
    const delivered = new Map(); for (const h of dl ?? []) if (berlinDay(h.created_at) === today && h.note !== "BringPlus (histori)" && h.orders?.status !== "cancelled") delivered.set(h.order_id, Number(h.orders?.total ?? 0));
    // refused / returned today: the time the sync first saw that status
    const { data: st } = await db.from("orders").select("total,bring_status,bring_status_at").eq("org_id", orgId).not("bring_status", "is", null).gte("bring_status_at", since30h).limit(2000);
    const seenToday = (re) => (st ?? []).filter((o) => re.test(o.bring_status) && berlinDay(o.bring_status_at) === today);
    const refused = seenToday(/refuzuar/i), returned = seenToday(/^E kthyer$/i);
    // money BringPlus holds for you: delivered but not yet paid out (parcel value minus BringPlus' postage)
    const owed = parcels.filter((p) => p.status === "E dorëzuar" || p.status === "Gati për likuidim");
    const owedSum = sum(owed, (p) => Math.max(0, p.total - p.cost));
    const pending = payouts.filter((q) => q.status && !/pranuar/i.test(q.status));
    const count = (st2) => parcels.filter((p) => p.status === st2).length;
    const label = new Date().toLocaleDateString("sq-AL", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Berlin" });
    const lines = [
      `🆕 Porosi të reja: ${fresh.length}${fresh.length ? ` · ${money(sum(fresh, (p) => p.total))}` : ""}`,
      `✅ Të dorëzuara: ${delivered.size}${delivered.size ? ` · ${money([...delivered.values()].reduce((a, b) => a + b, 0))}` : ""}`,
      `❌ Të refuzuara: ${refused.length}${refused.length ? ` · ${money(sum(refused, (o) => Number(o.total)))}` : ""}`,
      ...(returned.length ? [`↩️ Të kthyera: ${returned.length} · ${money(sum(returned, (o) => Number(o.total)))}`] : []),
      "",
      `🚚 Në shpërndarje tani: ${count("Në shpërndarje")}`,
      ...(count("Problematike") + count("Për refuzim") ? [`⚠️ Kërkojnë vëmendje: ${count("Problematike")} problematike, ${count("Për refuzim")} për refuzim`] : []),
      "",
      `💶 Te BringPlus (dorëzuara, ende pa u paguar): ${money(owedSum)} nga ${owed.length} dërgesa (afërsisht, pa postën)`,
      ...pending.map((q) => `   Pagesa ${q.id}: ${q.amount} · ${q.status}`),
      ...(await taxLines()),
      ...(await healthLines()),
    ];
    const title = test ? `Përmbledhja e ditës (provë) · ${label}` : `Përmbledhja e ditës · ${label}`;
    const { data: isNew, error } = await db.rpc("bring_notify", { p_org: orgId, p_key: test ? `summary-test:${test}` : `summary:${today}`, p_title: title, p_body: lines.join("\n"), p_sev: "info" });
    if (error) throw new Error(error.message);
    if (isNew) { await tgSend(`📋 <b>${esc(title)}</b>\n\n${esc(lines.join("\n"))}`, undefined, true); console.log("Përmbledhja e ditës u dërgua."); }
  }
  if (alerts) console.log(`${alerts} njoftime të reja u shtuan te ROY OS.`);
  // paced sending (Telegram allows ~1 message/second per chat); the cap only protects against a flood after a long outage
  const CAP = 25;
  const groups = new Map();
  for (const { p, g } of routine) { if (!groups.has(g.l)) groups.set(g.l, { i: g.i, rows: [] }); groups.get(g.l).rows.push(p); }
  for (const [l, { i, rows }] of groups) {
    const head = l === "Porosi e re" ? (rows.length > 1 ? "Porosi të reja" : "Porosi e re") : l;
    const list = rows.slice(0, 40).map((p) => `• ${esc(cap(p.name) || "—")}${p.city ? ` · ${esc(cap(p.city))}` : ""} — ${esc(first(p.product))}${p.total != null ? ` · ${esc(eurTxt(p.total))}` : ""}`);
    toPhone.push({ t: `${i} <b>${esc(head)} · ${rows.length}</b>\n\n${list.join("\n")}${rows.length > 40 ? `\n… edhe ${rows.length - 40} te ROY OS` : ""}`, silent: true });
  }
  try { await attachChats(db, orgId, toPhone.slice(0, CAP).filter((m) => m.find)); } catch (e) { console.log("Kujdes: kërkimi i bisedave dështoi: " + e.message); }
  for (const m of toPhone.slice(0, CAP)) { if (!(await tgSend(m.t, m.chat || undefined, true, !!m.silent, m.extra || null)) && m.extra) await tgSend(m.t, m.chat || undefined, true, !!m.silent); await pause(1100); }
  if (toPhone.length > CAP) await tgSend(`ℹ️ Edhe ${toPhone.length - CAP} njoftime të tjera i gjeni te ROY OS → Njoftimet.`, undefined, false, true);
  if (!DRY) await heartbeat(db, orgId, true, `${parcels.length} dërgesa · ${out.created} të reja · ${out.updated} statuse`);
  console.log(`\nPërfundoi${DRY ? " (provë, asgjë nuk u ndryshua)" : ""}: ${out.created} të reja, ${out.updated} statuse të përditësuara, ${out.skipped} të anashkaluara.`);
  if (out.failed.length) console.log("Probleme:", out.failed.map(([i, w]) => `${i}: ${w}`).join("; "));
}
// Sync health: recorded in ROY OS (Dashboard) and, when a sync starts failing or recovers, sent to Telegram.
const SOURCE = CLOUD ? "GitHub" : "Mac";
async function heartbeat(db, orgId, ok, message) {
  try {
    const { data: alert, error } = await db.rpc("sync_heartbeat", { p_org: orgId, p_source: SOURCE, p_ok: ok, p_message: message });
    if (error) return;
    if (alert) await tgSend(ok ? `✅ <b>Sinkronizimi me BringPlus punon sërish</b>\nBurimi: ${SOURCE}`
      : `⛔ <b>Sinkronizimi me BringPlus ka ndaluar</b>\nBurimi: ${SOURCE}\n\n${esc(message)}` + (/futur në BringPlus/.test(message) ? (CLOUD
        ? "\n\n👉 Sesioni i BringPlus në GitHub skadoi. Te Mac-u: <code>node scripts/bring-sync.mjs --login</code>, pastaj <code>node scripts/bring-sync.mjs --export-cloud</code> dhe përditësoni sekretin ROY_CLOUD te GitHub."
        : "\n\n👉 Te Mac-u: <code>node scripts/bring-sync.mjs --login</code>") : ""), undefined, true);
  } catch {}
}
async function failedHeartbeat(message) {
  try {
    const { url, anon } = env(); const email = kc("email"), pass = email ? kc(email) : ""; if (!email || !pass) return; // never prompt here
    const db = createClient(url, anon, { auth: { persistSession: false } });
    if ((await db.auth.signInWithPassword({ email, password: pass })).error) return;
    const { data: orgId } = await db.rpc("bootstrap_org"); if (orgId) await heartbeat(db, orgId, false, message);
  } catch {}
}
main().catch(async (e) => {
  console.error("Gabim:", e.message);
  if (!DRY && !LOGIN && !/sinkronizim tjetër/.test(e.message)) await failedHeartbeat(e.message.split("\n")[0].slice(0, 250));
  process.exit(1);
});
