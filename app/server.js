'use strict';
// PiBench dashboard — TinyServerLab
// Stateless Express app; all data lives in the dedicated PostgreSQL database.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT || 3000);
const INGEST_TOKEN = process.env.INGEST_TOKEN || '';
const TZ = process.env.TZ || 'UTC';                                   // day boundaries for kWh/day
const POWER_RETENTION_DAYS = Math.max(30, Number(process.env.POWER_RETENTION_DAYS || 400));
const BASE_PATH = (() => {
  let p = (process.env.BASE_PATH || '/pibench').trim();
  if (!p.startsWith('/')) p = '/' + p;
  return p.replace(/\/+$/, '');           // '' when hosted at /
})();

const pool = new Pool({
  host: process.env.DB_HOST || 'shared-postgres',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'pibench_db',
  user: process.env.DB_USER || 'pibench_db_user',
  password: process.env.DB_PASSWORD,
  max: 5,
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id           SERIAL PRIMARY KEY,
  label        TEXT        NOT NULL,
  notes        TEXT,
  captured_at  TIMESTAMPTZ NOT NULL,
  system       JSONB       NOT NULL DEFAULT '{}'::jsonb,
  settings     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  metrics      JSONB       NOT NULL DEFAULT '{}'::jsonb,
  samples      JSONB       NOT NULL DEFAULT '{}'::jsonb,
  version      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS runs_captured_at_idx ON runs (captured_at);

-- one row per minute from the host power sampler
CREATE TABLE IF NOT EXISTS power_minutes (
  ts         TIMESTAMPTZ PRIMARY KEY,
  watts      REAL        NOT NULL,
  watts_min  REAL,
  watts_max  REAL,
  samples    INTEGER,
  pmic_w     REAL,
  source     TEXT        NOT NULL
);
CREATE TABLE IF NOT EXISTS power_meta (
  id          INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  source      TEXT,
  interval_s  INTEGER,
  calibration JSONB,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

async function migrate() {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(SCHEMA);
      console.log('[pibench] schema ready');
      return;
    } catch (err) {
      if (attempt >= 30) throw err;
      console.log(`[pibench] waiting for database (${err.code || err.message}) ...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

// ---------- helpers ----------
function requireToken(req, res, next) {
  if (!INGEST_TOKEN) return res.status(503).json({ error: 'INGEST_TOKEN is not configured on the server' });
  const got = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(got);
  const b = Buffer.from(INGEST_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'invalid token' });
  next();
}

const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
function cleanNumberMap(obj, allowArrays) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof k !== 'string' || k.length > 300) continue;
    if (allowArrays) {
      if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'number' && Number.isFinite(x)).slice(0, 100);
    } else if (v === null || (typeof v === 'number' && Number.isFinite(v))) {
      out[k] = v;
    }
  }
  return out;
}
const asObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const runColumns = 'id, label, notes, captured_at, system, settings, metrics, version, created_at';

// ---------- routes ----------
const router = express.Router();

router.get('/healthz', async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true }); }
  catch { res.status(503).json({ ok: false }); }
});

router.get('/api/runs', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT ${runColumns} FROM runs ORDER BY captured_at, id`);
    res.json(rows);
  } catch (e) { next(e); }
});

router.get('/api/runs/:id(\\d+)', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT ${runColumns}, samples FROM runs WHERE id = $1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  } catch (e) { next(e); }
});

router.post('/api/runs', requireToken, express.json({ limit: '2mb' }), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (typeof b.label !== 'string' || !LABEL_RE.test(b.label)) return res.status(400).json({ error: 'label must match ' + LABEL_RE });
    const captured = new Date(b.captured_at || Date.now());
    if (Number.isNaN(captured.getTime())) return res.status(400).json({ error: 'invalid captured_at' });
    const metrics = cleanNumberMap(b.metrics, false);
    if (!Object.keys(metrics).length) return res.status(400).json({ error: 'metrics is empty' });
    const { rows } = await pool.query(
      `INSERT INTO runs (label, notes, captured_at, system, settings, metrics, samples, version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [b.label, typeof b.notes === 'string' ? b.notes.slice(0, 2000) : null, captured,
       asObject(b.system), asObject(b.settings), metrics, cleanNumberMap(b.samples, true),
       typeof b.pibench_version === 'string' ? b.pibench_version.slice(0, 32) : null]
    );
    res.status(201).json({ id: rows[0].id });
  } catch (e) { next(e); }
});

router.patch('/api/runs/:id(\\d+)', requireToken, express.json(), async (req, res, next) => {
  try {
    const { label, notes } = req.body || {};
    if (label !== undefined && (typeof label !== 'string' || !LABEL_RE.test(label))) return res.status(400).json({ error: 'bad label' });
    const { rowCount } = await pool.query(
      `UPDATE runs SET label = COALESCE($2, label), notes = CASE WHEN $3::boolean THEN $4 ELSE notes END WHERE id = $1`,
      [req.params.id, label ?? null, notes !== undefined, typeof notes === 'string' ? notes.slice(0, 2000) : null]
    );
    if (!rowCount) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.delete('/api/runs/:id(\\d+)', requireToken, async (req, res, next) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM runs WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});


// ---------- power ----------
const POWER_SOURCES = new Set(['pmic', 'shelly', 'shelly1', 'tasmota']);
const fin = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

router.post('/api/power/samples', requireToken, express.json({ limit: '8mb' }), async (req, res, next) => {
  try {
    const b = req.body || {};
    const source = String(b.source || '');
    if (!POWER_SOURCES.has(source)) return res.status(400).json({ error: 'unknown source' });
    if (!Array.isArray(b.rows) || b.rows.length > 50000) return res.status(400).json({ error: 'rows must be an array (max 50000)' });
    const cols = { ts: [], w: [], mn: [], mx: [], n: [], pm: [] };
    for (const r of b.rows) {
      const t = new Date(r && r.ts);
      const w = fin(r && r.w, 0, 200);
      if (Number.isNaN(t.getTime()) || w === null) continue;
      cols.ts.push(t.toISOString()); cols.w.push(w);
      cols.mn.push(fin(r.min, 0, 200)); cols.mx.push(fin(r.max, 0, 200));
      cols.n.push(Number.isInteger(r.n) ? r.n : null); cols.pm.push(fin(r.pmic, 0, 200));
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (cols.ts.length) {
        await client.query(
          `INSERT INTO power_minutes (ts, watts, watts_min, watts_max, samples, pmic_w, source)
           SELECT t, w, mn, mx, n, pm, $7 FROM unnest($1::timestamptz[], $2::real[], $3::real[], $4::real[], $5::int[], $6::real[]) AS u(t, w, mn, mx, n, pm)
           ON CONFLICT (ts) DO UPDATE SET watts = EXCLUDED.watts, watts_min = EXCLUDED.watts_min, watts_max = EXCLUDED.watts_max,
             samples = EXCLUDED.samples, pmic_w = EXCLUDED.pmic_w, source = EXCLUDED.source`,
          [cols.ts, cols.w, cols.mn, cols.mx, cols.n, cols.pm, source]);
      }
      const cal = asObject(b.calibration);
      await client.query(
        `INSERT INTO power_meta (id, source, interval_s, calibration, updated_at) VALUES (1, $1, $2, $3, now())
         ON CONFLICT (id) DO UPDATE SET source = EXCLUDED.source, interval_s = EXCLUDED.interval_s,
           calibration = EXCLUDED.calibration, updated_at = now()`,
        [source, Number.isInteger(b.interval_s) ? b.interval_s : null, {
          a: fin(cal.a, -100, 100), b: fin(cal.b, -100, 100),
          method: ['generic', 'usb-meter', 'plug-fit'].includes(cal.method) ? cal.method : 'generic',
          date: typeof cal.date === 'string' ? cal.date.slice(0, 10) : null,
          verify_error_pct: fin(cal.verify_error_pct, -1000, 1000),
        }]);
      await client.query(`DELETE FROM power_minutes WHERE ts < now() - make_interval(days => $1)`, [POWER_RETENTION_DAYS]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
    res.status(201).json({ stored: cols.ts.length, skipped: b.rows.length - cols.ts.length });
  } catch (e) { next(e); }
});

router.get('/api/power/summary', async (_req, res, next) => {
  try {
    const [meta, latest, stats, hourly, daily, fit] = await Promise.all([
      pool.query('SELECT source, interval_s, calibration, updated_at FROM power_meta WHERE id = 1'),
      pool.query('SELECT ts, watts, watts_min, watts_max, source FROM power_minutes ORDER BY ts DESC LIMIT 1'),
      pool.query(`SELECT
          avg(watts) FILTER (WHERE ts > now() - interval '24 hours') AS w_24h, count(*) FILTER (WHERE ts > now() - interval '24 hours') AS n_24h,
          avg(watts) FILTER (WHERE ts > now() - interval '7 days')   AS w_7d,  count(*) FILTER (WHERE ts > now() - interval '7 days')   AS n_7d,
          avg(watts) FILTER (WHERE ts > now() - interval '30 days')  AS w_30d, count(*) FILTER (WHERE ts > now() - interval '30 days')  AS n_30d,
          avg(watts) AS w_all, count(*) AS n_all, min(ts) AS first_ts, max(ts) AS last_ts,
          sum(watts) / 60000.0 AS kwh_all
        FROM power_minutes`),
      pool.query(`SELECT date_trunc('hour', ts) AS t, avg(watts) AS w, min(coalesce(watts_min, watts)) AS lo,
                         max(coalesce(watts_max, watts)) AS hi, count(*) AS n
                  FROM power_minutes WHERE ts > date_trunc('hour', now()) - interval '47 hours'
                  GROUP BY 1 ORDER BY 1`),
      pool.query(`SELECT to_char(date_trunc('day', ts AT TIME ZONE $1), 'YYYY-MM-DD') AS d,
                         sum(watts) / 60000.0 AS kwh, avg(watts) AS w, count(*) AS n
                  FROM power_minutes WHERE ts > now() - interval '31 days'
                  GROUP BY 1 ORDER BY 1`, [TZ]),
      pool.query(`SELECT regr_slope(watts, pmic_w) AS a, regr_intercept(watts, pmic_w) AS b, regr_r2(watts, pmic_w) AS r2,
                         count(*) AS n, min(pmic_w) AS pmic_lo, max(pmic_w) AS pmic_hi
                  FROM power_minutes WHERE pmic_w IS NOT NULL AND source <> 'pmic' AND ts > now() - interval '7 days'`),
    ]);
    const num = (v) => (v === null || v === undefined ? null : Number(v));
    const s = stats.rows[0];
    const f = fit.rows[0];
    res.set('Cache-Control', 'no-cache').json({
      tz: TZ,
      now: new Date().toISOString(),
      meta: meta.rows[0] || null,
      latest: latest.rows[0] ? { ...latest.rows[0], watts: num(latest.rows[0].watts) } : null,
      stats: {
        w_24h: num(s.w_24h), n_24h: num(s.n_24h), w_7d: num(s.w_7d), n_7d: num(s.n_7d),
        w_30d: num(s.w_30d), n_30d: num(s.n_30d), w_all: num(s.w_all), n_all: num(s.n_all),
        first_ts: s.first_ts, last_ts: s.last_ts, kwh_all: num(s.kwh_all),
      },
      hourly: hourly.rows.map((r) => ({ t: r.t, w: num(r.w), lo: num(r.lo), hi: num(r.hi), n: num(r.n) })),
      daily: daily.rows.map((r) => ({ d: r.d, kwh: num(r.kwh), w: num(r.w), n: num(r.n) })),
      plug_fit: num(f.n) >= 60 && f.a !== null
        ? { a: num(f.a), b: num(f.b), r2: num(f.r2), n: num(f.n), pmic_lo: num(f.pmic_lo), pmic_hi: num(f.pmic_hi) } : null,
    });
  } catch (e) { next(e); }
});

// HTML pages get a <base href> so every relative URL works behind the path prefix
const PUBLIC_DIR = path.join(__dirname, 'public');
const page = (file) => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8').replace('__BASE_HREF__', `${BASE_PATH}/`);
  return (_req, res) => res.type('html').set('Cache-Control', 'no-cache').send(html);
};
router.get(['/', '/index.html'], page('index.html'));
router.get(['/power', '/power.html'], page('power.html'));
router.use(express.static(PUBLIC_DIR, { index: false, maxAge: '1h' }));

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

if (BASE_PATH) {
  // /pibench  ->  /pibench/   (so the browser treats it as a folder)
  app.get(BASE_PATH, (req, res, next) => {
    if (req.originalUrl.split('?')[0] === BASE_PATH) {
      const q = req.originalUrl.slice(BASE_PATH.length);
      return res.redirect(301, `${BASE_PATH}/${q}`);
    }
    next();
  });
  app.use(BASE_PATH, router);
}
// Also serve at / so it works if the proxy strips the prefix (Caddy handle_path)
app.use('/', router);

app.use((err, _req, res, _next) => {
  console.error('[pibench]', err);
  res.status(err.status || 500).json({ error: err.expose ? err.message : 'internal error' });
});

migrate()
  .then(() => app.listen(PORT, () => console.log(`[pibench] listening on :${PORT}, base path "${BASE_PATH || '/'}"`)))
  .catch((err) => { console.error('[pibench] startup failed:', err.message); process.exit(1); });

process.on('SIGTERM', () => pool.end().finally(() => process.exit(0)));
