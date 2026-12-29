// Runs once a day (Vercel cron) so the free Supabase project stays active.
module.exports = async (req, res) => {
  try {
    const r = await fetch(process.env.SUPABASE_URL + "/rest/v1/profiles?select=user_id&limit=1", {
      headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: "Bearer " + process.env.SUPABASE_ANON_KEY },
    });
    return res.status(200).json({ ok: r.ok, status: r.status });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
};
