// Runs once a day (Vercel cron) so the free Supabase project stays active.
module.exports = async (req, res) => {
  try {
    const key = process.env.SUPABASE_SECRET_KEY || "";
    const h = { apikey: key };
    if (!key.startsWith("sb_")) h.Authorization = "Bearer " + key;
    const r = await fetch(process.env.SUPABASE_URL + "/rest/v1/bot_users?select=chat_id&limit=1", { headers: h });
    return res.status(200).json({ ok: r.ok, status: r.status });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
};
