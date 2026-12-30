// Telegram bot webhook: onboarding (BMI + goals), meal photo/text analysis with confirm/correct, daily summary.
const T = process.env.TELEGRAM_BOT_TOKEN;
const TG = "https://api.telegram.org/bot" + T;
const SB = process.env.SUPABASE_URL;
const SK = process.env.SUPABASE_SECRET_KEY || "";
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const tg = (m, body) =>
  fetch(`${TG}/${m}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json());
const say = (chat, text, kb) =>
  tg("sendMessage", { chat_id: chat, text, ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}) });

async function db(path, method = "GET", body, extra = {}) {
  const h = { apikey: SK, "Content-Type": "application/json", ...extra };
  if (!SK.startsWith("sb_")) h.Authorization = "Bearer " + SK;
  const r = await fetch(SB + "/rest/v1/" + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error("DB " + r.status + ": " + (await r.text()).slice(0, 200));
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const getUser = async chat => (await db(`bot_users?chat_id=eq.${chat}&select=*`))[0] || null;
const saveUser = u => db("bot_users", "POST", { ...u, updated_at: new Date().toISOString() }, { Prefer: "resolution=merge-duplicates,return=minimal" });
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
const r0 = n => Math.round(+n || 0);

// ---------- calculations ----------
function plan(b) {
  const bmi = b.w / Math.pow(b.h / 100, 2);
  const cat = bmi < 18.5 ? "תת משקל" : bmi < 25 ? "טווח תקין" : bmi < 30 ? "עודף משקל" : "השמנה";
  const bmr = 10 * b.w + 6.25 * b.h - 5 * b.age + (b.sex === "m" ? 5 : -161);
  const tdee = bmr * b.act;
  const c = r0(b.goal === "lose" ? tdee * 0.8 : b.goal === "gain" ? tdee * 1.1 : tdee);
  const p = r0(b.w * 1.8), f = r0(c * 0.25 / 9), cb = Math.max(0, r0((c - p * 4 - f * 9) / 4));
  return { bmi: bmi.toFixed(1), cat, tdee: r0(tdee), goals: { c, p, cb, f } };
}
const bar = (x, g) => { const n = Math.min(10, Math.round((g ? x / g : 0) * 10)); return "▓".repeat(n) + "░".repeat(10 - n); };

async function summary(chat, goals) {
  const meals = await db(`bot_meals?chat_id=eq.${chat}&day=eq.${today()}&select=*&order=created_at`);
  const t = { c: 0, p: 0, cb: 0, f: 0 };
  meals.forEach(m => { t.c += +m.c; t.p += +m.p; t.cb += +m.cb; t.f += +m.f; });
  const left = goals.c - t.c;
  return "📊 סיכום היום (" + meals.length + " ארוחות)\n\n" +
    `🔥 קלוריות: ${r0(t.c)} / ${goals.c}\n${bar(t.c, goals.c)}\n` + (left >= 0 ? `נשארו ${r0(left)} קל׳\n\n` : `חרגת ב-${r0(-left)} קל׳\n\n`) +
    `🥩 חלבון: ${r0(t.p)} / ${goals.p} ג׳\n${bar(t.p, goals.p)}\n` +
    `🍞 פחמימות: ${r0(t.cb)} / ${goals.cb} ג׳\n${bar(t.cb, goals.cb)}\n` +
    `🥑 שומן: ${r0(t.f)} / ${goals.f} ג׳\n${bar(t.f, goals.f)}`;
}

// ---------- Gemini ----------
const SCHEMA = '{"name":"שם קצר בעברית","items":[{"name":"שם בעברית","grams":0,"calories":0,"protein":0,"carbs":0,"fat":0}]}';
async function gemini(parts) {
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 45000);
  try {
    const g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: "application/json", temperature: 0.2 } }),
    });
    const d = await g.json();
    if (!g.ok) throw new Error((d.error && d.error.message) || "Gemini error");
    return JSON.parse(d.candidates[0].content.parts[0].text);
  } catch (e) { throw new Error(e.name === "AbortError" ? "הניתוח לקח יותר מדי זמן" : e.message); }
  finally { clearTimeout(timer); }
}
function normalize(j) {
  const items = j.items || [], t = { c: 0, p: 0, cb: 0, f: 0 };
  items.forEach(i => { t.c += +i.calories || 0; t.p += +i.protein || 0; t.cb += +i.carbs || 0; t.f += +i.fat || 0; });
  return { name: j.name || "ארוחה", items, c: r0(t.c), p: r0(t.p), cb: r0(t.cb), f: r0(t.f) };
}
const askPrompt = note => "אתה תזונאי. הערך את הרכב הארוחה (מהתמונה ו/או מהתיאור). " + (note ? "תיאור מהמשתמש: " + note + ". " : "") +
  "החזר JSON בלבד במבנה: " + SCHEMA + ". ערכים למנה כפי שמופיעה.";
const fixPrompt = (pending, text) => "זו ההערכה הנוכחית של ארוחה: " + JSON.stringify({ name: pending.name, items: pending.items }) +
  ". המשתמש מתקן: \"" + text + "\". עדכן את ההערכה בהתאם (אם נתן סך קלוריות, התאם את הפריטים כך שיסתכמו אליו) והחזר JSON בלבד באותו מבנה: " + SCHEMA;

function mealText(p) {
  return "🍽 " + p.name + "\n" + p.items.map(i => `• ${i.name}${i.grams ? " (~" + r0(i.grams) + " ג׳)" : ""} — ${r0(i.calories)} קל׳`).join("\n") +
    `\n\nסה״כ: ${p.c} קל׳ | חלבון ${p.p} ג׳ | פחמימות ${p.cb} ג׳ | שומן ${p.f} ג׳\n\nזה נראה נכון?`;
}
const CONFIRM_KB = [[{ text: "✅ אשר", callback_data: "ok" }, { text: "✏️ תקן", callback_data: "fix" }, { text: "❌ בטל", callback_data: "cancel" }]];

// ---------- onboarding ----------
const Q = {
  sex: ["מה המין שלך?", [[{ text: "גבר", callback_data: "sex:m" }, { text: "אישה", callback_data: "sex:f" }]]],
  age: ["בן/בת כמה את/ה? (מספר)"],
  h: ["מה הגובה שלך בס״מ? (למשל 175)"],
  w: ["כמה את/ה שוקל/ת בק״ג? (למשל 72.5)"],
  act: ["מה רמת הפעילות שלך?", [
    [{ text: "יושבני (כמעט בלי אימונים)", callback_data: "act:1.2" }],
    [{ text: "קלה (1-3 אימונים בשבוע)", callback_data: "act:1.375" }],
    [{ text: "בינונית (3-5 אימונים)", callback_data: "act:1.55" }],
    [{ text: "גבוהה (6-7 אימונים)", callback_data: "act:1.725" }],
    [{ text: "גבוהה מאוד (עבודה פיזית + אימונים)", callback_data: "act:1.9" }]]],
  goal: ["מה המטרה שלך?", [[{ text: "ירידה במשקל", callback_data: "goal:lose" }], [{ text: "שמירה על המשקל", callback_data: "goal:keep" }], [{ text: "עלייה במסה", callback_data: "goal:gain" }]]],
};
const ask = (chat, step) => say(chat, Q[step][0], Q[step][1]);
const NUM = { age: [10, 100], h: [100, 250], w: [30, 300] };
const NEXT = { sex: "age", age: "h", h: "w", w: "act", act: "goal" };

async function finishOnboarding(chat, u) {
  const b = u.data.tmp, p = plan(b);
  u.state = "idle"; u.data.body = b; u.data.goals = p.goals; delete u.data.tmp; await saveUser(u);
  await say(chat, `✅ מוכן!\n\nBMI: ${p.bmi} (${p.cat})\nשריפה יומית משוערת: ${p.tdee} קל׳\n\n🎯 היעדים היומיים שלך:\n🔥 קלוריות: ${p.goals.c}\n🥩 חלבון: ${p.goals.p} ג׳\n🍞 פחמימות: ${p.goals.cb} ג׳\n🥑 שומן: ${p.goals.f} ג׳\n\n` +
    "עכשיו שלח/י תמונה של ארוחה (אפשר להוסיף תיאור בכיתוב), או פשוט כתוב/י מה אכלת.\nפקודות: /summary סיכום היום, /undo ביטול הארוחה האחרונה, /reset הגדרה מחדש.\n\nההערכות הן קירוב ולא ייעוץ רפואי.");
}

// ---------- meal flow ----------
async function propose(chat, u, pending) {
  u.data.pending = pending; u.state = "confirm"; await saveUser(u);
  await say(chat, mealText(pending), CONFIRM_KB);
}
async function mealFromInput(chat, u, fileId, note) {
  await say(chat, "מנתח את הארוחה… ⏳ (עד חצי דקה)");
  const parts = [{ text: askPrompt(note) }];
  if (fileId) {
    const f = await tg("getFile", { file_id: fileId });
    const buf = Buffer.from(await (await fetch(`https://api.telegram.org/file/bot${T}/${f.result.file_path}`)).arrayBuffer());
    parts.push({ inlineData: { mimeType: "image/jpeg", data: buf.toString("base64") } });
  }
  await propose(chat, u, normalize(await gemini(parts)));
}

// ---------- main ----------
async function handle(upd) {
  const cb = upd.callback_query, m = cb ? cb.message : upd.message;
  if (!m) return;
  const chat = m.chat.id, text = (!cb && m.text || "").trim();
  if (cb) await tg("answerCallbackQuery", { callback_query_id: cb.id });
  if (text === "/id") return say(chat, "ה-chat id שלך: " + chat);

  const allowed = (process.env.ALLOWED_CHAT_IDS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(String(chat))) return say(chat, "הבוט הזה פרטי.");

  let u = await getUser(chat);
  if (!u) u = { chat_id: chat, state: "sex", data: {} };
  if (upd.update_id <= (u.data.last || 0)) return;
  u.data.last = upd.update_id;

  // commands
  if (text === "/start" || text === "/reset") {
    u.state = "sex"; u.data = { last: upd.update_id, tmp: {} }; await saveUser(u);
    await say(chat, "היי! 👋 אני בוט למעקב קלוריות. כמה שאלות קצרות כדי לחשב BMI ולבנות לך יעדים יומיים.");
    return ask(chat, "sex");
  }
  if (!u.data.goals && !Q[u.state]) { u.state = "sex"; u.data.tmp = {}; await saveUser(u); return ask(chat, "sex"); }
  if (u.data.goals && (text === "/summary" || text === "סיכום")) { await saveUser(u); return say(chat, await summary(chat, u.data.goals)); }
  if (u.data.goals && text === "/undo") {
    await saveUser(u);
    const last = (await db(`bot_meals?chat_id=eq.${chat}&day=eq.${today()}&select=*&order=created_at.desc&limit=1`))[0];
    if (!last) return say(chat, "אין ארוחות להיום לבטל.");
    await db(`bot_meals?id=eq.${last.id}`, "DELETE");
    return say(chat, `הארוחה "${last.name}" בוטלה.\n\n` + await summary(chat, u.data.goals));
  }

  // onboarding
  if (Q[u.state]) {
    const step = u.state; u.data.tmp = u.data.tmp || {};
    if (cb && cb.data.includes(":") && cb.data.split(":")[0] === step) {
      const v = cb.data.split(":")[1];
      u.data.tmp[step] = step === "act" ? parseFloat(v) : v;
    } else if (NUM[step] && text) {
      const n = parseFloat(text.replace(",", "."));
      if (!(n >= NUM[step][0] && n <= NUM[step][1])) { await saveUser(u); return say(chat, "לא הבנתי, כתוב/י מספר תקין. " + Q[step][0]); }
      u.data.tmp[step] = n;
    } else { await saveUser(u); return ask(chat, step); }
    if (step === "goal") return finishOnboarding(chat, u);
    u.state = NEXT[step]; await saveUser(u); return ask(chat, u.state);
  }

  // meal buttons
  if (cb) {
    await tg("editMessageReplyMarkup", { chat_id: chat, message_id: m.message_id, reply_markup: { inline_keyboard: [] } });
    const p = u.data.pending;
    if (!p) { await saveUser(u); return say(chat, "אין ארוחה ממתינה. שלח/י תמונה חדשה."); }
    if (cb.data === "ok") {
      await db("bot_meals", "POST", { chat_id: chat, day: today(), name: p.name, c: p.c, p: p.p, cb: p.cb, f: p.f }, { Prefer: "return=minimal" });
      delete u.data.pending; u.state = "idle"; await saveUser(u);
      return say(chat, "✅ נוסף ליום!\n\n" + await summary(chat, u.data.goals));
    }
    if (cb.data === "fix") { u.state = "fix"; await saveUser(u); return say(chat, "מה לתקן? כתוב/י למשל: \"היה 200 גרם אורז\" או \"זה בערך 600 קלוריות\"."); }
    if (cb.data === "cancel") { delete u.data.pending; u.state = "idle"; await saveUser(u); return say(chat, "בוטל. לא נוסף כלום."); }
    return saveUser(u);
  }

  // photo / text
  if (m.photo) {
    const fileId = m.photo[m.photo.length - 1].file_id;
    return mealFromInput(chat, u, fileId, m.caption || "");
  }
  if (text && (u.state === "confirm" || u.state === "fix") && u.data.pending) {
    await say(chat, "מעדכן את ההערכה… ⏳");
    return propose(chat, u, normalize(await gemini([{ text: fixPrompt(u.data.pending, text) }])));
  }
  if (text) return mealFromInput(chat, u, null, text);
  await saveUser(u);
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(200).send("ok");
  if (req.headers["x-telegram-bot-api-secret-token"] !== process.env.TELEGRAM_WEBHOOK_SECRET) return res.status(401).end();
  const upd = req.body || {};
  try { await handle(upd); }
  catch (e) {
    console.error(e);
    const m = upd.callback_query ? upd.callback_query.message : upd.message;
    if (m) { try { await say(m.chat.id, "אופס, משהו השתבש: " + String(e.message).slice(0, 150) + "\nנסה/י שוב."); } catch (_) {} }
  }
  return res.status(200).send("ok");
};
