// Guestbook for Vercel. Saves notes in an Upstash Redis database.
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

async function redis(...cmd) {
  const r = await fetch(URL_, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(cmd) });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error(d.error || 'Database error');
  return d.result;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!URL_ || !TOKEN) return res.status(500).json({ error: 'database_not_connected' });
  try {
    if (req.method === 'GET') {
      const rows = await redis('LRANGE', 'guestbook', 0, 499);
      return res.status(200).json({ entries: rows.map((x) => JSON.parse(x)) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });

    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const message = String(b.message || '').trim().slice(0, 400);
    const name = String(b.name || '').trim().slice(0, 40) || 'Anonymous';
    let website = String(b.website || '').trim().slice(0, 200);
    if (b.company) return res.status(400).json({ error: 'spam' });
    if (!message) return res.status(400).json({ error: 'empty' });
    if (website) {
      if (!/^https?:\/\//i.test(website)) website = 'https://' + website;
      if (!/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(website)) return res.status(400).json({ error: 'website' });
    }

    // at most 5 notes per visitor every 10 minutes
    const ip = String(req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
    const count = await redis('INCR', `gb:rate:${ip}`);
    if (count === 1) await redis('EXPIRE', `gb:rate:${ip}`, 600);
    if (count > 5) return res.status(429).json({ error: 'rate_limited' });

    const fresh = await redis('SET', `gb:dup:${ip}:${message.toLowerCase()}`, 1, 'NX', 'EX', 3600);
    if (!fresh) return res.status(409).json({ error: 'duplicate' });

    const entry = { name, message, website, created_at: new Date().toISOString() };
    await redis('LPUSH', 'guestbook', JSON.stringify(entry));
    return res.status(200).json({ entry });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'server' });
  }
}
