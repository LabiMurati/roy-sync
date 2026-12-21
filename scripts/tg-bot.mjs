#!/usr/bin/env node
// ROY AI chat bot. Runs next to the BringPlus sync on GitHub Actions: answers questions written in the
// "ROY AI" Telegram group. The answer is computed by ROY OS (/api/ai/ask) with the owner's own session.
// Customer data and messages are never written to the (public) GitHub log.
import { createClient } from "@supabase/supabase-js";

const CLOUD = process.env.ROY_CLOUD ? JSON.parse(Buffer.from(process.env.ROY_CLOUD, "base64").toString("utf8")) : null;
if (!CLOUD) { console.log("ROY AI bot: vetëm në GitHub (mungon ROY_CLOUD)."); process.exit(0); }
const MINUTES = Number(process.env.BOT_MINUTES || 330);
const APP = (CLOUD.app || process.env.ROY_APP_URL || "https://roy-jewelry-os.vercel.app").replace(/\/$/, "");
const TOKEN = CLOUD.kc?.tg_token; const EMAIL = CLOUD.kc?.email; const PASS = EMAIL ? CLOUD.kc?.[EMAIL] : "";
const tg = (method, body) => fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(65_000) }).then((r) => r.json()).catch(() => null);

const HELP = "👋 Jam ROY AI. Më shkruani çdo pyetje për biznesin, p.sh.:\n• Sa shita sot / këtë javë?\n• Cili produkt po shitet më shumë?\n• Cili qytet refuzon më shumë?\n• Çfarë të reklamoj këtë javë dhe me sa para?\n• Më shkruaj një caption për Instagram për Unaze Bow\n• Më jep 3 ide video për TikTok këtë javë\n\n🔎 Çdo mëngjes pas orës 8 ju dërgoj kërkimin e tregut (unaza, Pandora, sete, byzylykë). /kerko — kërkim i ri tani.\n🧾 /deklarova pasi ta dorëzosh deklaratën në EDI · /pagova pasi ta paguash fletëpagesën · /kontrollo — Kontabilisti AI kontrollon gjithçka tani.\n\nMë shkruani normalisht, si në bisedë.\n/harro — nis bisedë të re";


// ---------- Daily market research (rings, Pandora-style, sets, bracelets) ----------
const NEWS = [ // Kosovo and Albania first; global TikTok/Pandora queries to spot trends that are coming
  ["bizhuteri", "sq"], ["Pandora", "sq"], ["byzylyk", "sq"], ["gjerdan", "sq"], ["dhurata", "sq"], ["TikTok Kosovë", "sq"],
  ["TikTok Shqipëri", "sq"], ["trend TikTok", "sq"], ["oferta Prishtinë", "sq"], ["festat Kosovë", "sq"], ["influencer shqiptare", "sq"],
  ["TikTok trend jewelry", "en"], ["TikTok viral trend this week", "en"], ["TikTok trending sounds", "en"], ["Pandora charms trend", "en"],
  ["Pandora necklace new", "en"], ["charm bracelet TikTok", "en"], ["jewelry trends 2027", "en"],
];
const unxml = (t) => String(t ?? "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
const tagOf = (x, t) => unxml(x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1]);
async function rss(url) { try { const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20_000) }); return r.ok ? await r.text() : ""; } catch { return ""; } }
async function collectNews() {
  const items = [];
  for (const [q, lang] of NEWS) {
    const ed = lang === "sq" ? "hl=sq&gl=AL&ceid=AL:sq" : "hl=en-US&gl=US&ceid=US:en";
    const x = await rss(`https://news.google.com/rss/search?q=${encodeURIComponent(q + " when:7d")}&${ed}`);
    for (const it of (x.match(/<item>[\s\S]*?<\/item>/g) ?? []).slice(0, 7)) items.push({ q, title: tagOf(it, "title"), source: tagOf(it, "source"), date: tagOf(it, "pubDate").slice(0, 16) });
  }
  const trends = [];
  for (const geo of ["XK", "AL"]) { const t = await rss(`https://trends.google.com/trending/rss?geo=${geo}`); for (const it of (t.match(/<item>[\s\S]*?<\/item>/g) ?? []).slice(0, 20)) trends.push(`${geo === "XK" ? "Kosovë" : "Shqipëri"}: ${tagOf(it, "title")}`); }
  return { items, trends };
}
const ymd = (d) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Belgrade", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}`; };
const localDay = () => ymd(new Date());
const localHour = () => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Belgrade", hour: "2-digit", hour12: false }).format(new Date()));
async function dailyResearch(db, token, chat) {
  const { items, trends } = await collectNews();
  if (!items.length) { console.log("ROY AI kërkimi: nuk erdhën lajme."); return false; }
  const r = await fetch(`${APP}/api/ai/research`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ items, trends }), signal: AbortSignal.timeout(75_000) }).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : {};
  if (!j.ok) { console.log("ROY AI kërkimi: dështoi (" + String(j.error || r?.status || "rrjeti").slice(0, 60) + ")"); return false; }
  for (let i = 0; i < j.telegram.length; i += 3800) await tg("sendMessage", { chat_id: chat, text: (i ? "" : "🔎 ") + j.telegram.slice(i, i + 3800) });
  console.log(`ROY AI kërkimi: u ruajt (${items.length} lajme).`);
  return true;
}

// ---------- Tax reminders (Kosovo: quarterly declaration 1–15 of the month after each quarter) ----------
async function taxReminders(db, orgId, token) {
  const ops = CLOUD.kc?.tg_chat; if (!ops) return;
  const day = localDay(); const [Y, M, D] = day.split("-").map(Number);
  const r = await fetch(`${APP}/api/accounting/summary`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }).catch(() => null);
  const t = r?.ok ? await r.json().catch(() => null) : null; if (!t?.quarters) return;
  const notes = [];
  // the quarter that just ended is declared in Jan/Apr/Jul/Oct, days 1–15
  if ([1, 4, 7, 10].includes(M) && [1, 8, 13, 15].includes(D)) {
    const q = M === 1 ? 4 : (M - 1) / 3, year = M === 1 ? Y - 1 : Y;
    let quarter = t.quarters.find((x) => x.q === q);
    if (M === 1) { const r2 = await fetch(`${APP}/api/accounting/summary?y=${year}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }).catch(() => null); const t2 = r2?.ok ? await r2.json().catch(() => null) : null; quarter = t2?.quarters?.find((x) => x.q === 4); }
    if (quarter && quarter.due && !(quarter.declared && (quarter.paid || !quarter.totalDue))) {
      const eur = (n) => `${Number(n).toFixed(2).replace(".", ",")} €`;
      const left = 15 - D;
      notes.push([`tax:${year}:Q${q}:d${D}`, `🧾 Tatimi TM${q} ${year}: afati 15.${String(M).padStart(2, "0")}.${Y}${left ? ` (edhe ${left} ditë)` : " — SOT"}`,
        quarter.declared
          ? `✅ Deklarata është dorëzuar. Mbetet vetëm PAGESA:\n3️⃣ Paguaj ${eur(quarter.totalDue)} me fletëpagesën nga EDI (në çdo bankë ose e-banking) deri më 15.${String(M).padStart(2, "0")}.\nPastaj shkruaj /pagova këtu.`
          : [`Bëje sot, zgjat ~15 minuta:`,
             `1️⃣ Hyr në EDI (atk-ks.org → EDI).`,
             `2️⃣ Deklaratat → Deklarimi i tatimeve → formulari ${t.formCode}, periudha TM${q}/${year}.`,
             `   Te “Të ardhura nga tregtia” shkruaj: ${quarter.base.toFixed(2)}${quarter.base === 0 ? " (zero, por dorëzoje gjithsesi)" : ""}`,
             `   EDI duhet të nxjerrë: tatim ${eur(quarter.tax)} + pension ${eur(quarter.pension ?? 0)}. Nëse del ndryshe, mos e dorëzo, më shkruaj këtu.`,
             `   Dorëzo → shkruaj /deklarova këtu.`,
             ...(quarter.totalDue ? [`3️⃣ Paguaj ${eur(quarter.totalDue)} me fletëpagesën nga EDI → shkruaj /pagova këtu.`] : []),
             `Udhëzuesi i plotë: ROY OS → Kontabiliteti.`].join("\n")]);
    }
  }
  const eur2 = (n) => `${Number(n).toFixed(2).replace(".", ",")} €`;
  const f = t.forecast;
  // every Monday: what to put aside from last week's delivered orders
  if (f && new Date(day + "T12:00:00Z").getUTCDay() === 1 && f.lastWeek?.orders > 0)
    notes.push([`tax:reserve:${day}`, `💶 Kursimi për tatim: mbaj mënjanë ${eur2(f.lastWeek.reserve)}`,
      `Javën e kaluar: ${f.lastWeek.orders} porosi të dorëzuara (${eur2(f.lastWeek.total)}).\nPër çdo porosi: tatim ${eur2(f.taxPerOrder)} + pension ${eur2(f.pensionPerOrder)} = ${eur2(f.reservePerOrder)}.\nKëto para i duhen deklaratës së ardhshme. Mos i prek.`]);
  // once a month until set: no fiscal software = the biggest fine risk
  if (!t.sef && D >= 1) notes.push([`tax:sef:${Y}-${M}`, "⚠️ Kuponi fiskal: s'ke ende softuer fiskal", "Çdo porosi kërkon kupon fiskal, edhe online. Mjafton një SEF i certifikuar nga ATK, në telefon ose kompjuter (pa arkë). Hapat: ROY OS → Kontabiliteti → Kontabilisti. Kur ta kesh, shkruaje emrin aty."]);
  // VAT threshold coming within 60 days (forecast)
  if (f?.vat && !f.vat.already) { const dd = Math.ceil((new Date(f.vat.date + "T12:00:00").getTime() - Date.now()) / 864e5); if (dd <= 60) notes.push([`tax:vatsoon:${f.vat.date.slice(0, 7)}`, `⚠️ TVSH: me këtë ritëm e kalon 30.000 € rreth ${f.vat.date.split("-").reverse().join(".")}`, `Edhe ~${dd} ditë. Pas kalimit duhet regjistrim për TVSH brenda 15 ditëve, dhe shitjet në Kosovë marrin 18% TVSH. Planifikoje tani: ROY OS → Kontabiliteti → Kontabilisti.`]); }
  for (const lvl of [80, 95, 100]) if (t.vatPct >= lvl) notes.push([`tax:${Y}:vat:${lvl}`, lvl >= 100 ? "⚠️ Kaluat kufirin e TVSH-së (30.000 €)" : `⚠️ Qarkullimi ${t.vatPct}% e kufirit të TVSH-së`,
    lvl >= 100 ? "Regjistrimi për TVSH është i detyrueshëm brenda 15 ditëve. Hapni ROY OS → Kontabiliteti dhe pyesni asistentin për hapat sot." : `Mbeten ${Number(t.vatLeft).toFixed(0)} € deri te 30.000 €, kur regjistrimi për TVSH bëhet i detyrueshëm (brenda 15 ditëve). Pyesni asistentin te ROY OS → Kontabiliteti si të përgatiteni.`]);
  for (const [k, title, body] of notes) {
    const { data: fresh } = await db.rpc("bring_notify", { p_org: orgId, p_key: k, p_title: title, p_body: body.slice(0, 1400), p_sev: "warning" });
    if (fresh) await tg("sendMessage", { chat_id: ops, text: `${title}\n${body}` });
  }
}

// Kontabilisti AI: once a day after 08:30 it checks the whole accounting (stored for the page). Telegram only when something
// needs action, plus a short "all fine" every Monday.
let auditDay = "";
async function dailyAudit(db, orgId, token, force = false) {
  const ops = CLOUD.kc?.tg_chat; const day = localDay();
  if (!force && (auditDay === day || localHour() < 8)) return null;
  const { data: fresh } = force ? { data: true } : await db.rpc("bring_notify", { p_org: orgId, p_key: `tax:audit:${day}`, p_title: "Kontabilisti AI", p_body: "Kontrolli ditor i kontabilitetit.", p_sev: "info" });
  auditDay = day; if (!fresh) return null;
  const r = await fetch(`${APP}/api/accounting/audit`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(70_000) }).catch(() => null);
  const a = r?.ok ? await r.json().catch(() => null) : null; if (!a?.text) return force ? "⚠️ Kontrolli nuk u krye. Provo sërish pas pak." : null;
  const monday = new Date(day + "T12:00:00Z").getUTCDay() === 1;
  if (!force && ops && (a.status !== "ok" || monday)) await tg("sendMessage", { chat_id: ops, text: a.text });
  return a.text;
}

// Customers who don't answer the courier: ROY OS sends the one message itself (Facebook, inside 24 h) or we get one alert with the chat link.
// Logs stay without names (the workflow log is public).
async function noAnswer(token) {
  const ops = CLOUD.kc?.tg_chat; if (!ops || !token) return;
  const r = await fetch(`${APP}/api/social/auto`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(70_000) }).catch(() => null);
  const a = r?.ok ? await r.json().catch(() => null) : null;
  const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  if (a?.cards?.length && CLOUD.tt?.length) { // TikTok: find the customer's chat by the phone number written in it (read only)
    try { const want = a.cards.filter((c) => !c.sure);
      if (want.length) { const { spawnSync } = await import("node:child_process");
        const r = spawnSync(process.execPath, [new URL("./tiktok-inbox.mjs", import.meta.url).pathname, "--find"], { input: JSON.stringify(want.map((c, i) => ({ key: i, name: c.customer, phone: c.phone }))), timeout: 170_000, encoding: "utf8", env: process.env });
        for (const x of JSON.parse(String(r.stdout || "[]").trim().split("\n").pop() || "[]")) { const c = want[x.key]; if (!c || !x.user) continue; if (c.platform !== "tiktok" && x.by !== "phone") continue;
          Object.assign(c, { platform: "tiktok", where: "TikTok", link: x.uid ? `https://www.tiktok.com/messages?u=${x.uid}` : `https://www.tiktok.com/${x.user}`, direct: !!x.uid, profile: `https://www.tiktok.com/${x.user}`, exact: true, sure: x.by === "phone", tiktokUser: x.user, nick: x.nick || "" }); } }
    } catch { console.log("ROY AI: kërkimi në TikTok dështoi."); }
  }
  if (a?.cards?.length) {
    for (const c of a.cards) {
      const html = [`📵 <b>Nuk i përgjigjet postierit</b>`, "", `👤 ${esc(c.customer)}${c.city ? ` · ${esc(c.city)}` : ""}`, ...(c.phone ? [`📞 ${esc(c.phone)}`] : []), ...(c.courier ? [`🗨️ ${esc(c.courier)}`] : []),
        `📍 Biseda: <b>${esc(c.where)}</b>${c.tiktokUser ? ` ${esc(c.tiktokUser)}${c.nick && c.nick !== c.tiktokUser ? ` (${esc(c.nick)})` : ""}` : ""}${c.platform === "tiktok" && !c.tiktokUser ? " (nuk u gjet as në TikTok, as në Facebook/Instagram)" : c.sure ? " ✓ e gjetur me numrin e telefonit" : " (e gjetur me emrin, kontrollojeni)"}`,
        ...(!c.exact ? [`🔎 Kërkoni në chat: ${esc(c.customer)}`] : []),
        ...(c.tiktokUser && !c.direct ? ["ℹ️ Butoni hap profilin në TikTok: shtypni “Message”."] : []),
        "", "👇 Shtypni “📋 Kopjo mesazhin”, pastaj “💬 Hap bisedën”, ngjiteni dhe Send:", `<code>${esc(c.text)}</code>`].join("\n");
      const r1 = await tg("sendMessage", { chat_id: ops, text: html, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: { inline_keyboard: [[{ text: "📋 Kopjo mesazhin", copy_text: { text: String(c.text).slice(0, 256) } }], [{ text: `💬 Hap bisedën në ${c.where}`, url: c.link }], ...(c.direct ? [[{ text: "📱 Në iPhone: profili → Message", url: c.profile }]] : [])] } });
      if (!r1?.ok) await tg("sendMessage", { chat_id: ops, text: html, parse_mode: "HTML", disable_web_page_preview: true });
      await new Promise((r) => setTimeout(r, 1100));
    }
    console.log(`ROY AI: klientë pa përgjigje: ${a.alerts ?? 0} njoftime.`);
  } else if (a?.text) { await tg("sendMessage", { chat_id: ops, text: a.text, disable_web_page_preview: true }); console.log(`ROY AI: klientë pa përgjigje: ${a.sent ?? 0} dërguar, ${a.alerts ?? 0} njoftime.`); }
}

// "/deklarova [shuma]" in the ROY AI group: marks the quarter that is being declared now as declared today (and paid).
async function markDeclared(db, orgId, token, text) {
  const [Y, M] = localDay().split("-").map(Number);
  const year = M <= 1 ? Y - 1 : Y, prevQ = M <= 1 ? 4 : Math.floor((M - 1) / 3);
  const r = await fetch(`${APP}/api/accounting/summary?y=${year}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }).catch(() => null);
  const t = r?.ok ? await r.json().catch(() => null) : null; if (!t?.quarters) return "⚠️ Nuk i lexova tremujorët. Provoni sërish ose shënojeni te ROY OS → Kontabiliteti.";
  const q = t.quarters.find((x) => x.q === prevQ && !x.declared) ?? t.quarters.filter((x) => x.due && !x.declared).pop();
  if (!q) return "✅ Të gjithë tremujorët e mbyllur janë shënuar si të deklaruar.";
  const { error } = await db.rpc("mark_tax_step", { p_org: orgId, p_year: year, p_quarter: q.q, p_step: "declared", p_amount: null });
  if (error) return "⚠️ Nuk u ruajt: " + error.message;
  return q.totalDue ? `✅ TM${q.q} ${year}: deklarata u shënua si e dorëzuar.\n👉 Hapi i fundit: paguaj ${q.totalDue.toFixed(2).replace(".", ",")} € me fletëpagesën nga EDI deri më ${q.deadline.split("-").reverse().join(".")}, pastaj shkruaj /pagova.` : `✅ TM${q.q} ${year} u mbyll (deklaratë zero, s'ka pagesë).`;
}

// "/pagova [shuma]": the payment of the declared quarter is done.
async function markPaid(db, orgId, token, text) {
  const [Y, M] = localDay().split("-").map(Number);
  const years = M <= 3 ? [Y - 1, Y] : [Y];
  let q = null, year = Y;
  for (const yy of years) {
    const r = await fetch(`${APP}/api/accounting/summary?y=${yy}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }).catch(() => null);
    const t = r?.ok ? await r.json().catch(() => null) : null;
    const hit = t?.quarters?.find((x) => x.due && x.declared && !x.paid && x.totalDue > 0);
    if (hit) { q = hit; year = yy; break; }
  }
  if (!q) return "ℹ️ Nuk gjeta asnjë tremujor të deklaruar që pret pagesë. Nëse s’e ke shënuar deklaratën, shkruaj fillimisht /deklarova.";
  const m = text.match(/(\d+(?:[.,]\d{1,2})?)/); const paid = m ? Number(m[1].replace(",", ".")) : q.totalDue;
  const { error } = await db.rpc("mark_tax_step", { p_org: orgId, p_year: year, p_quarter: q.q, p_step: "paid", p_amount: paid });
  if (error) return "⚠️ Nuk u ruajt: " + error.message;
  return `✅ TM${q.q} ${year} u mbyll: paguar ${paid.toFixed(2).replace(".", ",")} €. Ruaje dëshminë e pagesës bashkë me deklaratën.${Math.abs(paid - q.totalDue) > 0.01 ? `\nKujdes: sistemi kishte llogaritur ${q.totalDue.toFixed(2).replace(".", ",")} €. Kontrollo fletëpagesën.` : ""}`;
}

async function main() {
  if (!TOKEN || !EMAIL || !PASS) { console.log("ROY AI bot: mungon Telegram ose hyrja."); return; }
  const db = createClient(CLOUD.url, CLOUD.anon, { auth: { persistSession: false, autoRefreshToken: true } });
  const { error } = await db.auth.signInWithPassword({ email: EMAIL, password: PASS }); if (error) { console.log("ROY AI bot: hyrja dështoi."); return; }
  const { data: orgId } = await db.rpc("bootstrap_org");
  const end = Date.now() + MINUTES * 60_000;
  let lastNoAnswer = 0; let offset = 0, chat = null, lastChatCheck = 0, lastResearchCheck = 0, researchDay = "", lastTaxCheck = 0; const history = new Map(); let answered = 0;
  console.log("ROY AI bot: aktiv.");
  while (Date.now() < end) {
    if (Date.now() - lastChatCheck > 5 * 60_000) { // the AI chat can be linked later by the sync (/ai)
      const { data: st } = await db.from("organization_settings").select("telegram_ai_chat").eq("org_id", orgId).maybeSingle();
      chat = st?.telegram_ai_chat || null; lastChatCheck = Date.now();
    }
    if (Date.now() - lastNoAnswer > 10 * 60_000) { lastNoAnswer = Date.now(); try { const { data: mac } = await db.from("sync_runs").select("last_ok_at").eq("org_id", orgId).eq("source", "Mac").maybeSingle(); // the Mac also looks the customer up in TikTok: it sends these while it is on
      if (!mac?.last_ok_at || Date.now() - new Date(mac.last_ok_at).getTime() > 20 * 60_000) { const { data: { session } } = await db.auth.getSession(); await noAnswer(session?.access_token); } } catch { console.log("ROY AI: kontrolli i klientëve pa përgjigje dështoi."); } }
    try { const { data: { session } } = await db.auth.getSession(); await dailyAudit(db, orgId, session?.access_token); } catch { console.log("ROY AI: kontrolli i kontabilitetit dështoi."); }
    if (Date.now() - lastTaxCheck > 3 * 3600_000 && localHour() >= 9) { lastTaxCheck = Date.now(); try { const { data: { session } } = await db.auth.getSession(); await taxReminders(db, orgId, session?.access_token); } catch (e) { console.log("ROY AI tatimet: kontrolli dështoi."); } }
    if (!chat) { await new Promise((r) => setTimeout(r, 60_000)); continue; }
    if (Date.now() - lastResearchCheck > 10 * 60_000 && localHour() >= 8 && researchDay !== localDay()) { // once a day, from 08:00
      lastResearchCheck = Date.now();
      const since = new Date(Date.now() - 20 * 3600_000).toISOString();
      const { data: done, error: rErr } = await db.from("ai_research").select("id, created_at").eq("org_id", orgId).gte("created_at", since).order("created_at", { ascending: false }).limit(1);
      const doneToday = !!done?.[0] && ymd(new Date(done[0].created_at)) === localDay();
      if (rErr) console.log("ROY AI kërkimi: kontrolli dështoi, provoj më vonë (" + String(rErr.message).slice(0, 60) + ")");
      else if (doneToday) researchDay = localDay();
      else { const { data: { session } } = await db.auth.getSession(); if (await dailyResearch(db, session?.access_token, chat)) researchDay = localDay(); }
    }
    const u = await tg("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] });
    if (!u?.ok) { await new Promise((r) => setTimeout(r, u?.error_code === 409 ? 30_000 : 5_000)); continue; }
    for (const up of u.result) {
      offset = up.update_id + 1;
      const m = up.message;
      if (m?.migrate_from_chat_id && String(m.migrate_from_chat_id) === String(chat)) { chat = String(m.chat.id); await db.rpc("set_telegram_ai_chat", { p_org: orgId, p_chat: chat }); continue; } // group became a supergroup
      // "/porosi" written in another group: that group becomes the NEW ORDERS chat (own notification sound). The sync reads it.
      const linkTxt = (m?.text || "").trim();
      if (m && !m.from?.is_bot && /^\/porosi(@\w+)?$/i.test(linkTxt) && String(m.chat?.id) !== String(chat) && String(m.chat?.id) !== String(CLOUD.kc?.tg_chat ?? "")) {
        const id = String(m.chat.id);
        const { data: isNew } = await db.rpc("bring_notify", { p_org: orgId, p_key: `tgchat:orders:${id}`, p_title: "Grupi i porosive të reja u lidh në Telegram", p_body: id, p_sev: "info" });
        try { await db.from("notifications").update({ read_at: new Date().toISOString() }).eq("org_id", orgId).eq("dedupe_key", `tgchat:orders:${id}`); } catch {}
        await tg("sendMessage", { chat_id: id, text: isNew === false ? "✅ Ky grup është tashmë i lidhur për porositë e reja." : "✅ Ky grup u lidh për POROSITË E REJA të Roy Jewelry.\nKëtu do të vijë çdo porosi e re nga BringPlus. Vendosni një zile të veçantë për këtë chat te Telegram → Notifications → Sound." });
        continue;
      }
      // the orders group became a supergroup: keep it linked under its new id
      if (m?.migrate_from_chat_id) { const { data: oc } = await db.from("notifications").select("id").eq("org_id", orgId).eq("dedupe_key", `tgchat:orders:${m.migrate_from_chat_id}`).limit(1); if (oc?.length) { await db.rpc("bring_notify", { p_org: orgId, p_key: `tgchat:orders:${m.chat.id}`, p_title: "Grupi i porosive të reja u lidh në Telegram", p_body: String(m.chat.id), p_sev: "info" }); try { await db.from("notifications").update({ read_at: new Date().toISOString() }).eq("org_id", orgId).like("dedupe_key", "tgchat:orders:%"); } catch {} continue; } }
      if (!m || String(m.chat?.id) !== String(chat) || m.from?.is_bot) continue;
      const text = (m.text || m.caption || "").trim(); if (!text) continue;
      if (/^\/ai(@\w+)?$/i.test(text)) continue; // the link command, handled by the sync
      if (/^\/(start|ndihme|help)(@\w+)?$/i.test(text)) { await tg("sendMessage", { chat_id: chat, text: HELP }); continue; }
      if (/^\/kerko(@\w+)?$/i.test(text)) { await tg("sendMessage", { chat_id: chat, text: "🔎 Po bëj kërkimin e tregut për Kosovë dhe Shqipëri… rreth 1 minutë." }); const { data: { session } } = await db.auth.getSession(); if (!(await dailyResearch(db, session?.access_token, chat))) await tg("sendMessage", { chat_id: chat, text: "⚠️ Kërkimi nuk u krye. Provoni sërish pas pak." }); continue; }
      if (/^\/kontrollo(@\w+)?\b/i.test(text)) { const { data: { session } } = await db.auth.getSession(); await tg("sendMessage", { chat_id: chat, text: (await dailyAudit(db, orgId, session?.access_token, true)) ?? "⚠️ Kontrolli nuk u krye." }); continue; }
      if (/^\/pagova(@\w+)?\b/i.test(text)) { const { data: { session } } = await db.auth.getSession(); await tg("sendMessage", { chat_id: chat, text: await markPaid(db, orgId, session?.access_token, text.replace(/^\/pagova(@\w+)?/i, "")) }); continue; }
      if (/^\/deklarova(@\w+)?\b/i.test(text)) { const { data: { session } } = await db.auth.getSession(); await tg("sendMessage", { chat_id: chat, text: await markDeclared(db, orgId, session?.access_token, text.replace(/^\/deklarova(@\w+)?/i, "")) }); continue; }
      if (/^\/harro(@\w+)?$/i.test(text)) { history.delete(chat); await tg("sendMessage", { chat_id: chat, text: "🧹 U nis bisedë e re." }); continue; }
      const q = text.replace(/^\/(p|pyet|q)(@\w+)?\s*/i, "").replace(/^@\w+\s*/, "");
      if (!q) { await tg("sendMessage", { chat_id: chat, text: "Shkruani pyetjen pas /p, p.sh. /p sa shita sot?" }); continue; }
      const turns = [...(history.get(chat) ?? []), { role: "user", text: q }].slice(-10);
      await tg("sendChatAction", { chat_id: chat, action: "typing" });
      const typing = setInterval(() => tg("sendChatAction", { chat_id: chat, action: "typing" }), 4500);
      let reply;
      try {
        const { data: { session } } = await db.auth.getSession();
        const r = await fetch(`${APP}/api/ai/ask`, { method: "POST", headers: { Authorization: `Bearer ${session?.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ history: turns, from: m.from?.first_name || "", channel: "telegram" }), signal: AbortSignal.timeout(70_000) });
        const j = await r.json().catch(() => ({}));
        reply = j.text || `⚠️ Nuk mora përgjigje (${j.error || "HTTP " + r.status}). Provoni sërish pas pak.`;
        if (j.text) history.set(chat, [...turns, { role: "assistant", text: j.text }].slice(-10));
      } catch { reply = "⚠️ ROY OS nuk u përgjigj me kohë. Provoni sërish."; }
      finally { clearInterval(typing); }
      for (let i = 0; i < reply.length; i += 4000) await tg("sendMessage", { chat_id: chat, text: reply.slice(i, i + 4000), reply_to_message_id: i ? undefined : m.message_id });
      answered++;
    }
  }
  console.log(`ROY AI bot: u ndal pas ${MINUTES} min (${answered} përgjigje).`);
}
main().catch((e) => { console.log("ROY AI bot: gabim " + (e?.message || "").slice(0, 80)); });
