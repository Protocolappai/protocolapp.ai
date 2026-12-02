// /api/nvda — the latest NVDA chart read.
//
//   POST  the bot sends a read as JSON, with "Authorization: Bearer <NVDA_PAGE_TOKEN>".
//   GET   the /nvda page fetches the latest read. No token: it holds prices and chart lines only.
//
// Environment variables (set in Vercel, never in this file):
//   NVDA_PAGE_TOKEN                          the shared secret; the same value is set on the bot's Heroku app
//   KV_REST_API_URL / KV_REST_API_TOKEN      the Upstash Redis store's REST address and token
//   (or UPSTASH_REDIS_REST_URL / _TOKEN)     — Vercel adds them when the store is connected to the project
//
// Nothing here knows about an account: the handler keeps only the fields listed below.

const crypto = require('crypto');

const KEY = 'nvda:latest';
const MAX_BYTES = 300 * 1024;
const MAX_CANDLES = 800;

function store() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  return url && token ? { url: url.replace(/\/+$/, ''), token } : null;
}

async function redis(st, command) {
  const answer = await fetch(st.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${st.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  if (!answer.ok) throw new Error(`store answered ${answer.status}`);
  return (await answer.json()).result;
}

function sameToken(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const oneOf = (v, allowed, otherwise) => (allowed.includes(v) ? v : otherwise);

// Keep only what the page draws; anything else in the body is dropped.
function clean(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!Array.isArray(body.candles) || body.candles.length < 1 || body.candles.length > MAX_CANDLES) return null;
  const candles = [];
  for (const c of body.candles) {
    if (!Array.isArray(c) || c.length < 5) return null;
    const row = c.slice(0, 6).map(num);
    if (row.slice(0, 5).some((v) => v === null)) return null;
    candles.push([row[0], row[1], row[2], row[3], row[4], row[5] === null ? 0 : row[5]]);
  }
  const point = (p) => (p && num(p.t) !== null && num(p.price) !== null ? { t: p.t, price: p.price } : null);
  const lines = (Array.isArray(body.lines) ? body.lines : []).slice(0, 4).map((l) => {
    if (!l || typeof l !== 'object') return null;
    const points = (Array.isArray(l.points) ? l.points : []).slice(0, 4).map(point).filter(Boolean);
    if (points.length < 2) return null;
    return { kind: oneOf(l.kind, ['resistance', 'support'], 'resistance'), words: text(l.words, 40),
             slope: num(l.slope), points, ahead: point(l.ahead) };
  }).filter(Boolean);
  const swings = (Array.isArray(body.swings) ? body.swings : []).slice(-40).map((s) =>
    (s && num(s.t) !== null && num(s.price) !== null
      ? { kind: oneOf(s.kind, ['high', 'low'], 'high'), t: s.t, price: s.price } : null)).filter(Boolean);
  const zones = (Array.isArray(body.zones) ? body.zones : []).slice(0, 30)
    .filter((z) => Array.isArray(z) && num(z[0]) !== null && num(z[1]) !== null).map((z) => [z[0], z[1]]);
  const d = body.daily && typeof body.daily === 'object' ? body.daily : null;
  if (num(body.as_of) === null || num(body.price) === null) return null;
  return {
    v: 1,
    symbol: text(body.symbol, 10) || 'NVDA',
    as_of: body.as_of,
    sent_at: num(body.sent_at),
    step_minutes: num(body.step_minutes) || 5,
    market: oneOf(body.market, ['open', 'closed'], 'closed'),
    version: text(body.version, 20),
    price: body.price,
    atr: num(body.atr),
    trend: oneOf(body.trend, ['up', 'down', 'sideways', 'unclear'], 'unclear'),
    bias: oneOf(body.bias, ['up', 'down', ''], ''),
    target: num(body.target),
    invalid: num(body.invalid),
    text: text(body.text, 600),
    daily: d ? { trend: oneOf(d.trend, ['up', 'down', 'sideways'], 'sideways'), text: text(d.text, 300) } : null,
    candles, swings, lines, zones,
  };
}

module.exports = async (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex');
  const st = store();

  if (req.method === 'GET') {
    if (!st) return res.status(503).json({ error: 'the store is not connected yet' });
    try {
      const saved = await redis(st, ['GET', KEY]);
      res.setHeader('Cache-Control', 'public, s-maxage=20, stale-while-revalidate=40');
      if (!saved) return res.status(200).json({ empty: true });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(200).send(saved);
    } catch (err) {
      return res.status(502).json({ error: 'the store could not be read' });
    }
  }

  if (req.method === 'POST') {
    const expected = (process.env.NVDA_PAGE_TOKEN || '').trim();
    if (!expected) return res.status(503).json({ error: 'NVDA_PAGE_TOKEN is not set on the site' });
    const header = String(req.headers.authorization || '');
    const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!given || !sameToken(given, expected)) return res.status(401).json({ error: 'wrong or missing token' });
    if (!st) return res.status(503).json({ error: 'the store is not connected yet' });
    let body = req.body;
    if (typeof body === 'string') {
      if (body.length > MAX_BYTES) return res.status(413).json({ error: 'too large' });
      try { body = JSON.parse(body); } catch (err) { return res.status(400).json({ error: 'not JSON' }); }
    }
    const data = clean(body);
    if (!data) return res.status(400).json({ error: 'not a chart read' });
    data.received_at = Math.floor(Date.now() / 1000);
    const saved = JSON.stringify(data);
    if (saved.length > MAX_BYTES) return res.status(413).json({ error: 'too large' });
    try {
      await redis(st, ['SET', KEY, saved]);
    } catch (err) {
      return res.status(502).json({ error: 'the store could not be written' });
    }
    return res.status(200).json({ ok: true });
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'GET or POST' });
};

module.exports.clean = clean;
