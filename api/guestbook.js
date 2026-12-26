// Guestbook for Vercel. Saves notes in an Redis database (REDIS_URL).
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const DB = process.env.REDIS_URL;

// Sends one command to Redis (no extra packages needed)
function redis(...cmd) {
  const u = new URL(DB);
  const enc = (a) => `*${a.length}\r\n` + a.map((x) => `$${Buffer.byteLength(String(x))}\r\n${x}\r\n`).join('');
  const cmds = u.password ? [['AUTH', decodeURIComponent(u.username || 'default'), decodeURIComponent(u.password)], cmd] : [cmd];
  return new Promise((resolve, reject) => {
    const opts = { host: u.hostname, port: Number(u.port) || 6379, servername: u.hostname };
    const sock = u.protocol === 'rediss:' ? tlsConnect(opts) : connect(opts);
    let buf = Buffer.alloc(0);
    const done = (err, val) => { sock.destroy(); err ? reject(err) : resolve(val); };
    sock.setTimeout(5000, () => done(new Error('Redis timeout')));
    sock.on('error', done);
    sock.on('close', () => reject(new Error('Redis closed')));
    sock.write(cmds.map(enc).join(''));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let i = 0;
      const read = () => {
        const end = buf.indexOf('\r\n', i);
        if (end < 0) throw 'more';
        const type = String.fromCharCode(buf[i]);
        const line = buf.toString('utf8', i + 1, end);
        i = end + 2;
        if (type === '+') return line;
        if (type === ':') return Number(line);
        if (type === '-') return new Error(line);
        const n = Number(line);
        if (n < 0) return null;
        if (type === '*') return Array.from({ length: n }, read);
        if (buf.length < i + n + 2) throw 'more';
        const v = buf.toString('utf8', i, i + n);
        i += n + 2;
        return v;
      };
      try {
        const out = cmds.map(read);
        const bad = out.find((x) => x instanceof Error);
        done(bad, out[out.length - 1]);
      } catch (e) {
        if (e !== 'more') done(e);
      }
    });
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!DB) return res.status(500).json({ error: 'database_not_connected' });
  try {
    if (req.method === 'GET') {
      const rows = await redis('LRANGE', 'guestbook', 0, 499);
      return res.status(200).json({ entries: rows.map((x) => {
        const n = JSON.parse(x);
        // the page needs an id on every note
        return { ...n, id: n.id || Date.parse(n.created_at).toString(16).slice(-8) };
      }) });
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

    const entry = { id: Math.random().toString(16).slice(2, 10), name, message, website, created_at: new Date().toISOString() };
    await redis('LPUSH', 'guestbook', JSON.stringify(entry));
    return res.status(200).json({ entry });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'server' });
  }
}
