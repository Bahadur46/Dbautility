'use strict';

const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
// After dotenv, so a developer's .env always wins; before config is built,
// so everything below sees the shipped values.
require('./defaults');

const required = ['MONGODB_URI'];

/**
 * Origins allowed when CORS_ORIGIN is not configured.
 *
 * A deployment reads this from the host's environment, and when that has not
 * been set yet the old default — localhost alone — left the deployed frontend
 * locked out of its own API with a 403 that looks like an application bug.
 * Listing the known frontend hosts here means a fresh deployment serves the
 * real site immediately; CORS_ORIGIN still overrides this entirely whenever a
 * deployment needs a different set.
 *
 * Both schemes of each host are listed on purpose: an origin is matched as an
 * exact string, so a page served over http:// sends "http://host" and an
 * https:// entry does not match it.
 */
const DEFAULT_CORS_ORIGINS = [
  'https://dba.erpthemes.com',
  'http://dba.erpthemes.com',
  // Vite dev server, and `vite preview` for checking a production build.
  'http://localhost:5173',
  'http://localhost:4173',
];

const config = {
  port: parseInt(process.env.PORT, 10) || 5000,
  nodeEnv: process.env.NODE_ENV || 'development',
  // No fallback on purpose. A connection string is a credential: hardcoding
  // one here put a live Atlas user and password into every clone of this
  // repository and into the deployment artifact. It comes from the
  // environment or the app does not start — see assertEnv() below.
  mongoUri: (process.env.MONGODB_URI || '').trim(),
  corsOrigin: (process.env.CORS_ORIGIN || DEFAULT_CORS_ORIGINS.join(','))
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  rateLimit: {
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
    max: parseInt(process.env.RATE_LIMIT_MAX, 10) || 1000,
  },
  // Start on an embedded database when the configured MongoDB is
  // unreachable. On by default outside production; forced off in production.
  allowInMemoryFallbackSetting: String(process.env.ALLOW_INMEMORY_FALLBACK || '').toLowerCase(),
  // Database that indexes are created on. Empty means "the database in
  // MONGODB_URI" — set it when the app's own records should live apart from
  // the data being indexed.
  targetDb: (process.env.TARGET_DB || '').trim(),
  // VIEW entries are by far the most numerous. Set LOG_VIEW_ACTIONS=false to
  // stop recording them — the other three actions keep their full trail.
  logViewActions: String(process.env.LOG_VIEW_ACTIONS || '').toLowerCase() !== 'false',
  // The nightly bot that drops indexes approved on the Index Health page.
  // OFF unless AUTO_DROP_ENABLED=true: it drops indexes on production with
  // nobody watching, so it runs only once someone has decided it should.
  autoDrop: {
    enabled: String(process.env.AUTO_DROP_ENABLED || '').toLowerCase() === 'true',
    // HH:MM, 24-hour. "1:00" is padded to "01:00": the clock it is compared
    // with always is, and an unpadded value would simply never fire.
    time: (process.env.AUTO_DROP_TIME || '01:00').trim().replace(/^(\d):/, '0$1:'),
    timezone: (process.env.AUTO_DROP_TIMEZONE || 'Asia/Kolkata').trim(),
    // The most it will drop in one night — a ceiling on a bad approval spree.
    maxPerRun: parseInt(process.env.AUTO_DROP_MAX_PER_RUN, 10) || 50,
  },
  // The same nightly bot, building the indexes approved from a long query's
  // suggestion. Its own switch, also OFF by default: building an index loads
  // the server, which is a different decision from dropping one. Runs at
  // AUTO_DROP_TIME, after the drops.
  autoCreate: {
    enabled: String(process.env.AUTO_CREATE_ENABLED || '').toLowerCase() === 'true',
    // Index builds are heavy — a far lower ceiling than for drops.
    maxPerRun: parseInt(process.env.AUTO_CREATE_MAX_PER_RUN, 10) || 10,
  },
  defaultUser: {
    userId: process.env.DEFAULT_USER_ID || 'u-1001',
    userName: process.env.DEFAULT_USER_NAME || 'System Administrator',
  },
  // Auto-track: every few minutes the slow-query collector reads each cluster's
  // server log and puts slow query shapes on the dashboard as PENDING long
  // queries. ON by default — it only reads getLog, which the Monitor page
  // already does, and writes nothing but the board. AUTO_TRACK_ENABLED=false
  // stops it.
  slowQueryCollector: {
    enabled: String(process.env.AUTO_TRACK_ENABLED || '').toLowerCase() !== 'false',
    intervalMinutes: Math.max(1, parseInt(process.env.AUTO_TRACK_INTERVAL_MINUTES, 10) || 5),
    // Which clusters are collected, comma-separated keys. "all" for every one.
    clusters: (process.env.AUTO_TRACK_CLUSTERS || 'colston,kamdhenu')
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean),
    // How far back each run looks: the slow queries of the last day.
    windowHours: Math.max(1, parseInt(process.env.AUTO_TRACK_WINDOW_HOURS, 10) || 24),
    // One run at least this slow, in ms, is enough to be tracked. Below the
    // server's slowms (100 ms by default) the log and profiler hold nothing, so
    // only running operations can be seen under it unless slowms is lowered.
    minMs: Math.max(1, parseInt(process.env.AUTO_TRACK_MIN_MS, 10) || 50),
    // Or: a COLLSCAN that read at least this many documents in one run, however
    // fast. A scan of 20,000 documents in 15 ms is still the work an index
    // removes, and it gets slower as the collection grows. From $queryStats.
    minDocs: Math.max(1, parseInt(process.env.AUTO_TRACK_MIN_DOCS, 10) || 1000),
    // Only full collection scans — the ones an index fixes. =false tracks any
    // plan over the threshold.
    collscanOnly: String(process.env.AUTO_TRACK_COLLSCAN_ONLY || '').toLowerCase() !== 'false',
    // New rows per cluster per run, slowest first — a ceiling on a noisy log.
    maxPerRun: Math.max(1, parseInt(process.env.AUTO_TRACK_MAX_PER_RUN, 10) || 25),
  },
  auth: {
    // Signs session tokens. A random secret is fine in development — it only
    // means restarts invalidate old tokens — but must be set in production.
    secret: process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex'),
    tokenTtlMs: parseInt(process.env.AUTH_TOKEN_TTL_MS, 10) || 365 * 24 * 60 * 60 * 1000,
  },
};

config.isProduction = config.nodeEnv === 'production';
config.allowInMemoryFallback =
  !config.isProduction && config.allowInMemoryFallbackSetting !== 'false';

/** Warn loudly in production when critical env vars are missing. */
function assertEnv() {
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length && config.isProduction) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
        'These normally come from config/defaults.js, which ships with the code ' +
        'so a deployment needs no host configuration — check that the key is ' +
        'present and non-empty there. A host environment variable or a local ' +
        '.env overrides it.'
    );
  }
  if (config.isProduction && !process.env.AUTH_SECRET) {
    throw new Error(
      'AUTH_SECRET must be set in production, or every restart signs all users ' +
        'out — it ships in config/defaults.js, so an empty value there is the ' +
        'likely cause.'
    );
  }
  if (missing.length) {
    // eslint-disable-next-line no-console
    console.warn(
      `[env] Using defaults for missing variables: ${missing.join(', ')} (copy .env.example to .env)`
    );
  }
}

module.exports = { config, assertEnv };
