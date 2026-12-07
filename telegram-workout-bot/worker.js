// Telegram workout bot on Cloudflare Workers + D1.
// Forward (or type) your workout messages; ask for daily/weekly volume.
//
// Log format:
//   Snatch Deadlift        exercise name
//   50kg 6x/4-2            weight, then sets split by "/"; 4-2 = cluster (one set of 6)
//   30kg 5x4               4 sets of 5
//   Pull Ups               no "kg" = bodyweight, counted in reps
//   5x/5x/5x/2x
//
// Env: BOT_TOKEN, WEBHOOK_SECRET (secrets) · ALLOWED_USERS, TZ_NAME (vars) · DB (D1 binding)

const HELP = `Forward me your workout messages (or type one). Forwarded messages are saved under the day they were originally sent. To pick the day yourself, put it on the first line, e.g. 2026-12-03.

/today – today's session
/day 2026-12-03 – one day
/week – this week, per day and per lift
/lastweek – last week
/weeks – volume for the last 8 weeks
/lifts – every lift: this week, last week, all time
/lift snatch deadlift – one lift: weekly volume, recent sessions, top weight
/undo – delete the last message you saved
/export – all sets as a CSV file`;

// ---------- parser ----------
const keyOf = s => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const titleCase = s => s.trim().replace(/\s+/g, " ").replace(/\s*\/\s*/g, " / ").replace(/(^|[\s\/])\S/g, c => c.toUpperCase());

function parseSets(str) {
  const sets = [];
  for (const p of str.split("/").map(s => s.trim()).filter(Boolean)) {
    let m;
    if ((m = p.match(/^(\d+)\s*x\s*(\d+)?$/i))) {           // 5x  or  5x4 (reps x sets)
      const n = m[2] ? +m[2] : 1;
      if (n > 30) return null;
      for (let i = 0; i < n; i++) sets.push({ reps: +m[1], label: m[1] });
    } else if (/^\d+(\s*-\s*\d+)+$/.test(p)) {              // 4-2 cluster = one set
      const pieces = p.split("-").map(Number);
      sets.push({ reps: pieces.reduce((a, b) => a + b, 0), label: pieces.join("-") });
    } else return null;
  }
  return sets.length ? sets : null;
}

export function parseLog(text) {
  const entries = [], unparsed = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:[-*•]\s+)/, "").replace(/\*\*|__/g, "").trim();
    if (!line) continue;
    let weight = null, rest = line;
    const w = rest.match(/\+?(\d+(?:[.,]\d+)?)\s*kgs?\b/i);
    if (w) { weight = parseFloat(w[1].replace(",", ".")); rest = (rest.slice(0, w.index) + " " + rest.slice(w.index + w[0].length)).trim(); }
    const m = rest.match(/^(.*?)\s*(\d[\d\sxX\-\/]*)$/);
    const name = (m ? m[1] : rest).replace(/[:\-–]+$/, "").trim();
    const sets = m ? parseSets(m[2]) : null;
    if (sets) {
      if (/[a-z]/i.test(name)) current = titleCase(name);
      if (!current) { unparsed.push(line); continue; }
      entries.push({ ex: current, key: keyOf(current), weight, sets });
    } else if (!w && !m && /[a-z]/i.test(line)) {
      current = titleCase(name);                            // exercise header
    } else {
      unparsed.push(line);
    }
  }
  return { entries, unparsed };
}

const repsOf = e => e.sets.reduce((a, s) => a + s.reps, 0);
const volOf = e => (e.weight == null ? 0 : e.weight * repsOf(e));
const fmt = n => Math.round(n).toLocaleString("en-US");
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// per-exercise totals from a list of entries, in first-seen order
function byLift(entries) {
  const out = new Map();
  for (const e of entries) {
    const x = out.get(e.key) || { name: e.ex, vol: 0, reps: 0, sets: 0, top: 0, bw: true, days: new Set() };
    x.vol += volOf(e); x.reps += repsOf(e); x.sets += e.sets.length;
    if (e.weight != null) { x.bw = false; x.top = Math.max(x.top, e.weight); }
    if (e.day) x.days.add(e.day);
    out.set(e.key, x);
  }
  return [...out.values()];
}
const liftLine = x => x.bw ? `${esc(x.name)}: ${x.reps} reps (${x.sets} set${x.sets === 1 ? "" : "s"})`
                          : `${esc(x.name)}: ${fmt(x.vol)} kg (${x.sets} set${x.sets === 1 ? "" : "s"}, top ${x.top} kg)`;
const totalVol = entries => entries.reduce((a, e) => a + volOf(e), 0);
const totalSets = entries => entries.reduce((a, e) => a + e.sets.length, 0);

// ---------- dates ----------
const dayIn = (ts, tz) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts * 1000));
function addDays(iso, n) { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const weekStart = iso => addDays(iso, -((new Date(iso + "T00:00:00Z").getUTCDay() + 6) % 7));
const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const pretty = iso => { const d = new Date(iso + "T00:00:00Z"); return `${DOW[(d.getUTCDay() + 6) % 7]} ${d.getUTCDate()} ${d.toLocaleString("en-US", { month: "short", timeZone: "UTC" })}`; };

function bar(v, max, width = 12) {
  if (!v || !max) return "";
  const n = (v / max) * width, full = Math.floor(n);
  return "█".repeat(full) + (["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"][Math.floor((n - full) * 8)] || "");
}

// ---------- storage ----------
async function load(env, uid, from, to) {
  const { results } = await env.DB.prepare("SELECT day, text FROM logs WHERE user_id = ? AND day BETWEEN ? AND ? ORDER BY day, id")
    .bind(uid, from, to).all();
  return results.flatMap(r => parseLog(r.text).entries.map(e => ({ ...e, day: r.day })));
}

// ---------- replies ----------
function dayReport(entries, iso) {
  if (!entries.length) return `${pretty(iso)}: nothing logged.`;
  return `<b>${pretty(iso)}</b>\n` + byLift(entries).map(liftLine).join("\n") +
    `\n<b>Total ${fmt(totalVol(entries))} kg</b> · ${totalSets(entries)} sets`;
}

async function weekReport(env, uid, ws) {
  const we = addDays(ws, 6);
  const entries = await load(env, uid, ws, we);
  const prev = totalVol(await load(env, uid, addDays(ws, -7), addDays(ws, -1)));
  const days = Array.from({ length: 7 }, (_, i) => addDays(ws, i));
  const perDay = days.map(d => totalVol(entries.filter(e => e.day === d)));
  const max = Math.max(...perDay);
  const rows = days.map((d, i) => `${DOW[i]} ${bar(perDay[i], max).padEnd(13)}${perDay[i] ? fmt(perDay[i]) : "–"}`);
  const tv = totalVol(entries);
  const change = prev ? `\nPrevious week: ${fmt(prev)} kg` : "";
  const n = new Set(entries.map(e => e.day)).size;
  return `<b>Week of ${pretty(ws)}</b>\n<pre>${rows.join("\n")}</pre>` +
    (entries.length ? byLift(entries).map(liftLine).join("\n") + "\n" : "") +
    `<b>Total ${fmt(tv)} kg</b> · ${totalSets(entries)} sets · ${n} session${n === 1 ? "" : "s"}${change}`;
}

async function command(cmd, arg, env, uid, today) {
  switch (cmd) {
    case "/start": case "/help":
      return HELP + `\n\nYour user ID: ${uid}`;
    case "/today":
      return dayReport(await load(env, uid, today, today), today);
    case "/day": {
      const d = (arg.match(/\d{4}-\d{2}-\d{2}/) || [])[0];
      if (!d) return "Usage: /day 2026-12-03";
      return dayReport(await load(env, uid, d, d), d);
    }
    case "/week":
      return weekReport(env, uid, weekStart(today));
    case "/lastweek":
      return weekReport(env, uid, addDays(weekStart(today), -7));
    case "/weeks": {
      const starts = Array.from({ length: 8 }, (_, i) => addDays(weekStart(today), (i - 7) * 7));
      const entries = await load(env, uid, starts[0], addDays(starts[7], 6));
      const vols = starts.map(ws => totalVol(entries.filter(e => weekStart(e.day) === ws)));
      const max = Math.max(...vols);
      return `<b>Weekly volume (kg)</b>\n<pre>` +
        starts.map((ws, i) => `${ws.slice(5)} ${bar(vols[i], max).padEnd(13)}${vols[i] ? fmt(vols[i]) : "–"}`).join("\n") + "</pre>";
    }
    case "/lifts": {
      const all = await load(env, uid, "0000-01-01", "9999-12-31");
      if (!all.length) return "Nothing logged yet.";
      const ws = weekStart(today), lws = addDays(ws, -7);
      const amount = (x, k) => { const y = byLift(all.filter(e => e.key === k && (x === "all" || weekStart(e.day) === x)))[0];
        return !y ? "–" : y.bw ? `${y.reps} reps` : `${fmt(y.vol)} kg`; };
      const lifts = byLift(all).map(x => ({ ...x, key: keyOf(x.name) })).sort((a, b) => b.vol - a.vol || b.reps - a.reps);
      return "<b>Lifts</b> (this week · last week · all time)\n" + lifts.map(x =>
        `<b>${esc(x.name)}</b>: ${amount(ws, x.key)} · ${amount(lws, x.key)} · ${amount("all", x.key)}` +
        (x.bw ? "" : `, top ${x.top} kg`)).join("\n") + "\n\nDetails: /lift name";
    }
    case "/lift": {
      const want = keyOf(arg);
      if (!want) return "Usage: /lift snatch deadlift";
      const all = await load(env, uid, "0000-01-01", "9999-12-31");
      const names = new Map(all.map(e => [e.key, e.ex]));
      let keys = names.has(want) ? [want] : [...names.keys()].filter(k => k.includes(want));
      if (!keys.length) return `No lift matching "${esc(arg)}". Your lifts:\n` + [...names.values()].map(esc).join("\n");
      if (keys.length > 1) return "Which one?\n" + keys.map(k => `/lift ${esc(names.get(k).toLowerCase())}`).join("\n");
      const k = keys[0], mine = all.filter(e => e.key === k);
      const x = byLift(mine)[0], unit = x.bw ? "reps" : "kg";
      const amt = es => (x.bw ? es.reduce((a, e) => a + repsOf(e), 0) : totalVol(es));
      const starts = Array.from({ length: 8 }, (_, i) => addDays(weekStart(today), (i - 7) * 7));
      const wk = starts.map(ws => amt(mine.filter(e => weekStart(e.day) === ws)));
      const wmax = Math.max(...wk);
      const days = [...new Set(mine.map(e => e.day))].slice(-6).reverse();
      const sess = days.map(d => {
        const es = mine.filter(e => e.day === d);
        const sets = es.map(e => `${e.weight == null ? "" : e.weight + "kg "}${e.sets.map(s => s.label).join("/")}`).join(", ");
        return `<b>${pretty(d)}</b>: ${fmt(amt(es))} ${unit}\n  ${esc(sets)}`;
      });
      return `<b>${esc(x.name)}</b>\nWeekly ${x.bw ? "reps" : "volume (kg)"}:\n<pre>` +
        starts.map((ws, i) => `${ws.slice(5)} ${bar(wk[i], wmax).padEnd(13)}${wk[i] ? fmt(wk[i]) : "–"}`).join("\n") + "</pre>" +
        `Recent sessions:\n${sess.join("\n")}\n\n` +
        `All time: ${fmt(amt(mine))} ${unit} · ${x.sets} sets · ${x.days.size} session${x.days.size === 1 ? "" : "s"}` + (x.bw ? "" : ` · top ${x.top} kg`);
    }
    case "/undo": {
      const row = await env.DB.prepare("SELECT id, day, text FROM logs WHERE user_id = ? ORDER BY id DESC LIMIT 1").bind(uid).first();
      if (!row) return "Nothing to undo.";
      await env.DB.prepare("DELETE FROM logs WHERE id = ?").bind(row.id).run();
      return `Deleted the message saved for ${pretty(row.day)}:\n<pre>${esc(row.text.slice(0, 300))}</pre>`;
    }
    default:
      return "Unknown command.\n\n" + HELP;
  }
}

async function saveWorkout(env, uid, msg, text) {
  // day: date typed on first line > original date of a forwarded message > date sent
  const lines = text.split(/\r?\n/);
  let day;
  if (/^\d{4}-\d{2}-\d{2}$/.test(lines[0].trim())) { day = lines[0].trim(); text = lines.slice(1).join("\n").trim(); }
  else day = dayIn(msg.forward_origin?.date || msg.forward_date || msg.date, env.TZ_NAME || "UTC");

  const { entries, unparsed } = parseLog(text);
  if (!entries.length) return "No sets found, nothing saved. Send /help for the format.";
  const res = await env.DB.prepare("INSERT OR IGNORE INTO logs (user_id, day, text, created_at) VALUES (?, ?, ?, ?)")
    .bind(uid, day, text, Math.floor(Date.now() / 1000)).run();
  if (!res.meta.changes) return `Already saved for ${pretty(day)}, skipped.`;

  const dayEntries = await load(env, uid, day, day);
  const ws = weekStart(day);
  const weekVol = totalVol(await load(env, uid, ws, addDays(ws, 6)));
  let out = `✅ Saved for <b>${pretty(day)}</b>\n` + byLift(entries).map(liftLine).join("\n") +
    `\nThis message: ${fmt(totalVol(entries))} kg · ${totalSets(entries)} sets`;
  if (dayEntries.length > entries.length) out += `\nWhole day: ${fmt(totalVol(dayEntries))} kg`;
  out += `\nWeek so far: ${fmt(weekVol)} kg`;
  if (unparsed.length) out += `\n⚠️ Couldn't read: ${unparsed.map(l => `<code>${esc(l)}</code>`).join(", ")}`;
  return out;
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}

async function sendCsv(env, chatId, uid) {
  const entries = await load(env, uid, "0000-01-01", "9999-12-31");
  const q = s => `"${String(s).replace(/"/g, '""')}"`;
  const rows = ["date,exercise,weight_kg,set,reps,cluster"];
  for (const e of entries) e.sets.forEach((s, i) => rows.push([e.day, q(e.ex), e.weight ?? "", i + 1, s.reps, q(s.label)].join(",")));
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("document", new Blob([rows.join("\n")], { type: "text/csv" }), "workouts.csv");
  await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
}

export async function handleUpdate(update, env) {
  const msg = update.message;
  if (!msg) return;
  const uid = String(msg.from?.id ?? "");
  const reply = text => tg(env, "sendMessage", { chat_id: msg.chat.id, text, parse_mode: "HTML", reply_to_message_id: msg.message_id });
  if (msg.chat?.type !== "private") return;                 // ignore groups and channels
  const allowed = (env.ALLOWED_USERS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!allowed.includes(uid)) {
    // during setup (no users yet) tell the sender their ID; afterwards ignore strangers silently
    if (!allowed.length) return reply(`Your user ID is ${uid}. Put it in ALLOWED_USERS and deploy again.`);
    return;
  }

  const text = (msg.text || msg.caption || "").trim();
  if (!text) return;
  const today = dayIn(msg.date, env.TZ_NAME || "UTC");
  if (text.startsWith("/")) {
    const [cmd, ...rest] = text.split(/\s+/);
    const c = cmd.split("@")[0].toLowerCase();
    if (c === "/export") return sendCsv(env, msg.chat.id, uid);
    return reply(await command(c, rest.join(" "), env, uid, today));
  }
  return reply(await saveWorkout(env, uid, msg, text));
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // one-time: open https://<worker>/setup?key=<WEBHOOK_SECRET> to connect the bot
    if (url.pathname === "/setup") {
      if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) return new Response("wrong key", { status: 403 });
      const r = await tg(env, "setWebhook", { url: `${url.origin}/webhook`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message"] });
      await tg(env, "setMyCommands", { commands: [
        ["today", "Today's session"], ["week", "This week"], ["lastweek", "Last week"], ["weeks", "Last 8 weeks"],
        ["lifts", "All lifts: this week, last week, all time"], ["lift", "One lift: /lift snatch deadlift"], ["day", "One day: /day 2026-12-03"], ["undo", "Delete last saved message"],
        ["export", "Download CSV"], ["help", "How to use"]].map(([command, description]) => ({ command, description })) });
      return Response.json(r);
    }
    if (req.method !== "POST" || url.pathname !== "/webhook") return new Response("not found", { status: 404 });
    if (req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
    try { await handleUpdate(await req.json(), env); } catch (e) { console.error(e); }
    return new Response("ok");
  },
};
