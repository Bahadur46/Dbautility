'use strict';

const clusters = require('../config/clusters');
const { runWithCluster, activeCluster, activeDataConnection } = require('../config/clusterConnections');
const OpCounterSample = require('../models/OpCounterSample');
const ClusterProbeFailure = require('../models/ClusterProbeFailure');
const ApiError = require('../utils/ApiError');

/**
 * Every operation that hit each cluster over the last N hours (12 by default).
 *
 * serverStatus counters are totals since mongod started, so a window needs a
 * reading at each end. This service stores one reading per cluster every few
 * minutes and answers a window by adding up the differences between
 * consecutive readings inside it, plus one fresh reading taken now.
 *
 * Adding pair by pair (rather than "now minus 12 hours ago") is what survives a
 * restart: across a restart the counters start again from zero, so that pair
 * contributes the new process's own totals instead of a negative number.
 *
 * Until the sampler has been running for the whole window, the answer covers
 * what it has and says so in `coveredHours`.
 *
 * Read-only on the customer's servers: one serverStatus per cluster per run.
 */

const SAMPLE_EVERY_MS = Math.max(1, Number(process.env.OPCOUNTER_SAMPLE_MINUTES) || 5) * 60 * 1000;
const COMMAND_TIMEOUT_MS = 8000;
const DEFAULT_HOURS = 12;
const MAX_HOURS = 72;
// A fresh reading answers several dashboards at once for this long.
const FRESH_TTL_MS = 30 * 1000;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function fromStatus(clusterKey, status) {
  return {
    cluster: clusterKey,
    at: new Date(),
    uptime: num(status.uptime),
    host: status.host || '',
    version: status.version ? String(status.version) : null,
    opcounters: {
      query: num(status.opcounters?.query),
      insert: num(status.opcounters?.insert),
      update: num(status.opcounters?.update),
      delete: num(status.opcounters?.delete),
      getmore: num(status.opcounters?.getmore),
      command: num(status.opcounters?.command),
    },
    documents: {
      inserted: num(status.metrics?.document?.inserted),
      updated: num(status.metrics?.document?.updated),
      deleted: num(status.metrics?.document?.deleted),
      returned: num(status.metrics?.document?.returned),
    },
    scanned: {
      keys: num(status.metrics?.queryExecutor?.scanned),
      documents: num(status.metrics?.queryExecutor?.scannedObjects),
      collectionScans: num(status.metrics?.queryExecutor?.collectionScans?.nonTailable),
    },
    latency: {
      readsMicros: num(status.opLatencies?.reads?.latency),
      readsOps: num(status.opLatencies?.reads?.ops),
      writesMicros: num(status.opLatencies?.writes?.latency),
      writesOps: num(status.opLatencies?.writes?.ops),
    },
    connections: {
      current: num(status.connections?.current),
      available: num(status.connections?.available),
    },
    cache: {
      usedBytes: num(status.wiredTiger?.cache?.['bytes currently in the cache']),
      maxBytes: num(status.wiredTiger?.cache?.['maximum bytes configured']),
      dirtyBytes: num(status.wiredTiger?.cache?.['tracked dirty bytes in the cache']),
    },
  };
}

const dateOf = (v) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/**
 * The primary's latest election, from replSetGetStatus. Null when it cannot be
 * read (standalone, missing role, timeout) — the reading is stored without it.
 */
async function readElection(client) {
  try {
    const s = await withTimeout(client.db('admin').command({ replSetGetStatus: 1 }), COMMAND_TIMEOUT_MS, 'replSetGetStatus');
    const m = s?.electionCandidateMetrics;
    if (!m) return null;
    return {
      term: num(m.electionTerm),
      reason: m.lastElectionReason ? String(m.lastElectionReason) : null,
      at: dateOf(m.lastElectionDate),
      writableAt: dateOf(m.wMajorityWriteAvailabilityDate),
      timeoutMs: num(m.electionTimeoutMillis),
    };
  } catch {
    return null;
  }
}

/** Raised when the API holds no connection to the cluster: not the cluster's fault. */
const NOT_CONNECTED = 'Cluster is not connected';

/**
 * One serverStatus reading of a cluster. Throws with a readable reason.
 * withElection: also read the primary's election (stored readings only).
 */
function readCluster(cluster, { withElection = false } = {}) {
  return runWithCluster(cluster.key, async () => {
    // runWithCluster falls back to the default connection for a cluster that is
    // not connected, which would file another server's counters under this one.
    const client = activeCluster()?.key === cluster.key ? activeDataConnection()?.getClient() : null;
    if (!client) throw new Error(NOT_CONNECTED);
    let status;
    try {
      status = await withTimeout(
        // wiredTiger stays in: the trend charts need its cache figures.
        client.db('admin').command({ serverStatus: 1, repl: 0, locks: 0, tcmalloc: 0 }),
        COMMAND_TIMEOUT_MS,
        'serverStatus'
      );
    } catch (err) {
      if (err.code === 13 || /not authorized|Unauthorized/i.test(err.message || '')) {
        throw new Error('Not allowed to read serverStatus — the database user needs the clusterMonitor role');
      }
      throw err;
    }
    const reading = fromStatus(cluster.key, status);
    if (withElection) reading.election = await readElection(client);
    return reading;
  });
}

const fresh = new Map(); // cluster key -> { at, promise }

/** A reading taken now (shared for a few seconds between callers). */
function readNow(cluster) {
  const hit = fresh.get(cluster.key);
  if (hit && Date.now() - hit.at < FRESH_TTL_MS) return hit.promise;
  const promise = readCluster(cluster);
  fresh.set(cluster.key, { at: Date.now(), promise });
  promise.catch(() => fresh.delete(cluster.key));
  return promise;
}

/** Store one reading per connected cluster. Never throws. */
async function sampleAll() {
  await Promise.all(
    clusters.clusters.map(async (cluster) => {
      let sample;
      try {
        sample = await readCluster(cluster, { withElection: true });
      } catch (err) {
        // A cluster that is down leaves a gap in the readings; the window figure
        // reports how much it covers. The failure is kept too, so the downtime
        // of an upgrade can be measured — unless the API itself has no
        // connection, or lacks the role: the cluster was not down then.
        const msg = String(err?.message || err);
        if (msg !== NOT_CONNECTED && !/clusterMonitor|not authori/i.test(msg)) {
          await ClusterProbeFailure.create({ cluster: cluster.key, at: new Date(), error: msg.slice(0, 300) }).catch(() => {});
        }
        return;
      }
      await OpCounterSample.create(sample).catch(() => {});
    })
  );
}

/** Difference between two readings of one field, restart-aware. */
function delta(prev, next, restarted) {
  if (next === null || next === undefined) return null;
  if (restarted) return next; // counters began again from zero
  if (prev === null || prev === undefined) return null;
  const d = next - prev;
  return d < 0 ? next : d; // a counter that went down was reset
}

const GROUPS = {
  opcounters: ['query', 'insert', 'update', 'delete', 'getmore', 'command'],
  documents: ['inserted', 'updated', 'deleted', 'returned'],
  scanned: ['keys', 'documents', 'collectionScans'],
};

function emptyTotals() {
  const out = {};
  for (const [group, fields] of Object.entries(GROUPS)) {
    out[group] = Object.fromEntries(fields.map((f) => [f, null]));
  }
  return out;
}

/** Sum the pairwise deltas over a time-ordered list of readings. */
function sumWindow(readings) {
  const totals = emptyTotals();
  for (let i = 1; i < readings.length; i += 1) {
    const a = readings[i - 1];
    const b = readings[i];
    const restarted = a.uptime !== null && b.uptime !== null && b.uptime < a.uptime;
    for (const [group, fields] of Object.entries(GROUPS)) {
      for (const f of fields) {
        const d = delta(a[group]?.[f], b[group]?.[f], restarted);
        if (d !== null) totals[group][f] = (totals[group][f] || 0) + d;
      }
    }
  }
  return totals;
}

/**
 * UTC milliseconds of today's `minutes` past midnight on the wall clock of
 * `timeZone` ("today" being today in that zone). Two passes, so a zone whose
 * offset differs at midnight and at the target time still lands exactly.
 */
function todayAt(minutes, timeZone, nowMs = Date.now()) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const parts = (ms) => Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]));
  const offsetAt = (ms) => {
    const p = parts(ms);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  };
  const d = parts(nowMs);
  const wall = Date.UTC(d.year, d.month - 1, d.day, 0, 0, 0) + minutes * 60000;
  let utc = wall - offsetAt(wall);
  utc = wall - offsetAt(utc);
  return utc;
}

/**
 * The window a cluster's executed count covers.
 *   - A cluster with office hours (config/clusters.js `slowHours`, e.g. Colston
 *     and Kamdhenu): TODAY from the start of the hours to now, stopping at the
 *     end of the hours once they are over. Before they start, nothing yet.
 *   - Any other cluster: the last `hours` hours up to now.
 */
function windowOf(cluster, hours, nowMs = Date.now()) {
  const sh = cluster.slowHours;
  if (!sh) return { since: nowMs - hours * 3600 * 1000, until: nowMs, live: true, hours, label: `Last ${hours} h` };
  const since = todayAt(sh.from, sh.timeZone, nowMs);
  const end = todayAt(sh.to, sh.timeZone, nowMs);
  // The length of the office hours: 9 AM – 5 PM is 8 h.
  const span = Math.round(((sh.to - sh.from) / 60) * 10) / 10;
  return { since, until: Math.min(nowMs, end), live: nowMs < end, notStarted: nowMs < since, hours: span, hoursOf: sh.label, label: `Today ${sh.label}`, end };
}

async function windowFor(cluster, hours) {
  const base = { key: cluster.key, label: cluster.label };
  const win = windowOf(cluster, hours);
  // hours: the window's length (12 h, or 8 h for 9 AM – 5 PM); hoursOf: the office hours, when it has them.
  const windowInfo = {
    from: new Date(win.since).toISOString(),
    to: new Date(win.until).toISOString(),
    label: win.label,
    hours: win.hours,
    hoursOf: win.hoursOf || null,
  };
  if (win.notStarted) {
    return {
      ...base,
      ok: true,
      collecting: false,
      notStarted: true,
      coveredHours: 0,
      totals: null,
      window: windowInfo,
      note: `Counting starts at ${cluster.slowHours.label.split(' – ')[0]} today.`,
    };
  }

  let now;
  try {
    now = await readNow(cluster);
  } catch (err) {
    return { ...base, ok: false, error: err.message, coveredHours: 0, totals: null, window: windowInfo };
  }

  let stored = [];
  try {
    stored = await OpCounterSample.find({ cluster: cluster.key, at: { $gte: new Date(win.since), $lte: new Date(win.until) } })
      .sort({ at: 1 })
      .select({ _id: 0, at: 1, uptime: 1, opcounters: 1, documents: 1, scanned: 1 })
      .lean();
  } catch {
    stored = [];
  }

  // With no stored reading yet, the server's own uptime still bounds a window:
  // if mongod started inside it, its counters ARE the window's totals.
  const startedAt = now.uptime !== null ? Date.now() - now.uptime * 1000 : null;
  if (startedAt !== null && startedAt >= win.since && startedAt <= win.until) {
    const zero = { at: new Date(startedAt), uptime: 0, ...emptyTotals() };
    for (const g of Object.keys(GROUPS)) for (const f of GROUPS[g]) zero[g][f] = 0;
    stored = [zero, ...stored.filter((s) => s.at.getTime() >= startedAt)];
  }

  // A window still open ends with a reading taken now; a closed one (office
  // hours over) ends with the last sample stored before it closed.
  const readings = win.live ? [...stored, now] : stored;
  if (readings.length < 2) {
    return {
      ...base,
      ok: true,
      collecting: true,
      coveredHours: 0,
      totals: null,
      window: windowInfo,
      note: win.live ? 'First reading taken — the count starts with the next sample.' : 'No samples were taken in this window.',
    };
  }

  const first = new Date(readings[0].at).getTime();
  const last = new Date(readings[readings.length - 1].at).getTime();
  const coveredHours = Math.round(((last - first) / 3600000) * 10) / 10;
  // Short of the window by more than a quarter of an hour = still collecting
  // (the sampler started late, or missed part of it).
  const expectedHours = (win.until - win.since) / 3600000;
  return {
    ...base,
    ok: true,
    collecting: coveredHours < expectedHours - 0.25,
    coveredHours,
    totals: sumWindow(readings),
    // What was actually tracked inside the window: first and last reading, and
    // the minutes between them (e.g. 11:00 AM – 12:06 PM, 66 min of 12 hrs).
    window: {
      ...windowInfo,
      trackedFrom: new Date(first).toISOString(),
      trackedTo: new Date(last).toISOString(),
      trackedMinutes: Math.round((last - first) / 60000),
    },
  };
}

function addInto(target, source) {
  for (const [group, fields] of Object.entries(GROUPS)) {
    for (const f of fields) {
      const v = source?.[group]?.[f];
      if (v !== null && v !== undefined) target[group][f] = (target[group][f] || 0) + v;
    }
  }
}

/**
 * GET /dashboard/dba/executed?cluster&hours
 * -> { data: { hours, total, totals: { opcounters, documents, scanned }, byCluster: [...] }, meta }
 * `total` is query + insert + update + delete + getmore (commands are listed
 * apart: they include the driver's own pings and would swamp the figure).
 */
/*
 * Version upgrades. Each stored reading carries the MongoDB version; when two
 * consecutive readings of a cluster differ, the cluster was upgraded between
 * them. The dashboard shows the cluster's card in red for UPGRADE_FLAG_HOURS
 * after that. Only a version change counts — a plain restart does not.
 * Readings taken before the version was recorded (null) are skipped, so the
 * first deploy of this code never reports a false upgrade.
 */
const UPGRADE_FLAG_HOURS = 12;

const isNewer = (a, b) => {
  const pa = String(a).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
};

/*
 * Atlas upgrades that keep the version (tier change, maintenance, patch build)
 * show up as a rolling restart: every member is restarted in turn and the
 * primary is handed to a member that has just come back. So "the primary moved
 * to another host whose uptime is under ROLLING_RESTART_UPTIME_S" is read as an
 * upgrade. An ordinary failover hands it to a member that has been running for
 * a long time, and a member restarting in place keeps its host, so neither is
 * flagged.
 */
const ROLLING_RESTART_UPTIME_S = 60 * 60;

/*
 * Steps of one rolling restart follow each other within minutes (DotIn's tier
 * change: hand-overs at 7:12, 7:17 and 7:32, each member restarted 1–2 min
 * after the last came back). A longer pause means a separate event.
 */
const ROLLING_STEP_GAP_MS = 30 * 60 * 1000;

/*
 * The replica set a reading came from, from its member host. An Atlas member
 * is "atlas-eclvuo-shard-00-01.x3jsp4.mongodb.net"; dropping the member part
 * ("-shard-00-01") and the port leaves one name for the whole set. Another
 * host is kept whole. When this changes between two readings the cluster's
 * connection string was pointed at a different server — nothing was upgraded,
 * so neither a version change nor a primary hand-over across it counts.
 */
const serverOf = (host) =>
  String(host || '')
    .toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/-shard-\d+-\d+(?=\.)/, '');

/** The latest upgrade (version change or rolling restart) in the last UPGRADE_FLAG_HOURS, or null. Never throws. */
async function upgradeOf(cluster) {
  try {
    const since = new Date(Date.now() - UPGRADE_FLAG_HOURS * 3600 * 1000);
    // The readings in the window, plus the last one before it — the version and
    // primary the cluster had when the window opened.
    const fields = { _id: 0, at: 1, version: 1, host: 1, uptime: 1, 'cache.maxBytes': 1, election: 1 };
    const [before] = await OpCounterSample.find({ cluster: cluster.key, at: { $lt: since } })
      .sort({ at: -1 })
      .limit(1)
      .select(fields)
      .lean();
    const inWindow = await OpCounterSample.find({ cluster: cluster.key, at: { $gte: since } })
      .sort({ at: 1 })
      .select(fields)
      .lean();
    const failures = await ClusterProbeFailure.find({ cluster: cluster.key, at: { $gte: since } })
      .sort({ at: 1 })
      .select({ _id: 0, at: 1 })
      .lean()
      .catch(() => []);
    return findUpgrade(before ? [before, ...inWindow] : inWindow, failures);
  } catch {
    return null;
  }
}

/*
 * Which way a rolling restart went. Atlas sizes the WiredTiger cache from the
 * tier's RAM (about half of it), so a smaller cache after the restart means
 * the cluster was moved to a smaller tier — a downgrade — and a larger one an
 * upgrade. Within TIER_CHANGE_RATIO either way (or not recorded) the tier is
 * taken as unchanged, and the restart is reported as an upgrade, as before.
 */
const TIER_CHANGE_RATIO = 0.05;

const cacheOf = (r) => {
  const n = Number(r?.cache?.maxBytes);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function restartDirection(rows, i, startedAtMs) {
  // Before: the last reading taken before the first member was restarted.
  let before = null;
  for (let j = i - 1; j >= 0 && before === null; j -= 1) {
    if (Date.parse(new Date(rows[j].at).toISOString()) < startedAtMs) before = cacheOf(rows[j]);
  }
  // After: the latest reading, once every member is on the new size.
  let after = null;
  for (let j = rows.length - 1; j >= i && after === null; j -= 1) after = cacheOf(rows[j]);
  if (before === null || after === null) return 'up';
  return after < before * (1 - TIER_CHANGE_RATIO) ? 'down' : 'up';
}

const minutesBetween = (fromIso, toIso) => Math.max(1, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60000));

/*
 * When the cluster went down for the change seen at rows[i], and when it was
 * back. Back: rows[i], the first reading on the new primary / version. Down:
 * when that primary was restarted (from its uptime) if that is known and recent,
 * else the last reading before the change, else rows[i] itself. A gap in the
 * readings (the sampler could not reach the cluster) is thus counted as down.
 */
function outageOf(rows, i) {
  const r = rows[i];
  const backAtMs = Date.parse(new Date(r.at).toISOString());
  const prev = rows[i - 1];
  const prevMs = prev ? Date.parse(new Date(prev.at).toISOString()) : null;
  const up = Number(r.uptime);
  const restartedMs = Number.isFinite(up) && up < ROLLING_RESTART_UPTIME_S ? backAtMs - up * 1000 : null;
  // The restart time when it lies after the last good reading (the cluster was
  // still up at that reading); otherwise that reading.
  let downAtMs = backAtMs;
  if (restartedMs !== null && (prevMs === null || restartedMs >= prevMs)) downAtMs = restartedMs;
  else if (prevMs !== null && prevMs <= backAtMs) downAtMs = prevMs;
  const downAt = new Date(downAtMs).toISOString();
  const backAt = new Date(backAtMs).toISOString();
  return { downAt, backAt, downMinutes: minutesBetween(downAt, backAt) };
}

const msOf = (v) => {
  const n = v ? Date.parse(new Date(v).toISOString()) : NaN;
  return Number.isFinite(n) ? n : null;
};

/*
 * The time the cluster was actually down during a change (fromMs, toMs]: not
 * how long the change took, but how long writes could not be taken.
 *   - Each primary change: from its election to majority writes again
 *     (electionCandidateMetrics, stored with each reading). A failover — the
 *     old primary died — also had electionTimeoutMillis of silence before the
 *     election, so that is added for reason 'electionTimeout'. A planned
 *     hand-over (Atlas tier change: 'stepUpRequestSkipDryRun') is typically
 *     well under a second.
 *   - Each run of failed readings (ClusterProbeFailure): from the first failure
 *     to the next good reading — the cluster did not answer at all.
 * Overlaps are counted once. Unknown (seconds null) when a primary change has
 * no election recorded (readings from before this was stored, or no role), or
 * the primary restarted in place: the dashboard then says so instead of
 * guessing.
 */
function downtimeOf(rows, failures, fromMs, toMs) {
  const spans = [];
  const seenTerms = new Set();
  let known = true;
  let primaryChanges = 0;
  for (let j = 1; j < rows.length; j += 1) {
    const r = rows[j];
    const p = rows[j - 1];
    const atMs = msOf(r.at);
    if (atMs === null || atMs <= fromMs || atMs > toMs) continue;
    const e = r.election;
    const eAt = msOf(e?.at);
    const eWritable = msOf(e?.writableAt);
    const electedInWindow = eAt !== null && eAt >= fromMs - 60 * 1000 && eAt <= atMs;
    if (electedInWindow && e.term !== null && !seenTerms.has(e.term)) {
      seenTerms.add(e.term);
      if (eWritable === null) known = false;
      else {
        const silence = e.reason === 'electionTimeout' ? Number(e.timeoutMs) || 0 : 0;
        spans.push([eAt - silence, Math.max(eAt, eWritable)]);
      }
    }
    if (p.host && r.host && p.host !== r.host) {
      primaryChanges += 1;
      if (!electedInWindow) known = false;
    } else if (p.host === r.host && Number(r.uptime) < Number(p.uptime)) {
      known = false; // the primary itself restarted: down, but for how long is not recorded
    }
  }
  // Runs of failed readings: down from the first failure to the next good reading.
  const good = rows.map((r) => msOf(r.at)).filter((n) => n !== null);
  for (const f of failures || []) {
    const fMs = msOf(f.at);
    if (fMs === null || fMs < fromMs || fMs > toMs) continue;
    const next = good.find((n) => n > fMs);
    spans.push([fMs, next ?? toMs]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur = null;
  for (const s of spans) {
    if (cur && s[0] <= cur[1]) cur[1] = Math.max(cur[1], s[1]);
    else {
      if (cur) total += cur[1] - cur[0];
      cur = [...s];
    }
  }
  if (cur) total += cur[1] - cur[0];
  return {
    downtimeSeconds: known ? Math.round(total / 100) / 10 : null,
    wentDownAt: known && spans.length ? new Date(spans[0][0]).toISOString() : null,
    primaryChanges,
  };
}

/**
 * The latest upgrade or downgrade in time-ordered readings
 * ({ at, version, host, uptime, cache.maxBytes }), with `until` = when the flag
 * ends. Pure — no database.
 *   kind 'version': { from, to } are the versions.
 *   kind 'restart': rolling restart, version unchanged; { from, to } are both the
 *   version (or null when it was not recorded), `at` is when the first member
 *   was restarted.
 *   direction 'up' | 'down': an upgrade (shown in red) or a downgrade (green).
 *   changeFrom / changeTo / changeMinutes: how long the change took (outageOf).
 *   downtimeSeconds / wentDownAt / primaryChanges: how long the cluster was
 *   actually down in it, from when (downtimeOf). failures: ClusterProbeFailure
 *   rows ({ at }).
 * `label` is the text to show ("Upgraded 8.0.3 → 8.0.4" / "Downgraded (rolling restart, 9.0.7)").
 */
function findUpgrade(rows, failures = []) {
  let found = null;
  // Readings without a version (taken before it was recorded, or by an older
  // build of this service) are skipped for the version compare only.
  let lastVersion = null;
  let lastServer = '';
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const v = r.version || null;
    // Moved to another server: start afresh from this reading. Whatever the
    // old server went through is no longer this cluster's news, so it is
    // dropped too.
    const server = serverOf(r.host);
    if (server && lastServer && server !== lastServer) {
      lastServer = server;
      lastVersion = v;
      found = null;
      continue;
    }
    if (server) lastServer = server;
    let transient = false;
    if (v && lastVersion && v !== lastVersion) {
      if (isNewer(v, lastVersion)) {
        found = { kind: 'version', direction: 'up', from: lastVersion, to: v, at: new Date(r.at).toISOString(), ...outageOf(rows, i) };
      } else {
        // Lower than before. If the next reading is back on the old version,
        // this one landed on a member not yet upgraded in a rolling upgrade —
        // not a downgrade, and not a new baseline either.
        const next = rows[i + 1]?.version;
        transient = Boolean(next) && !isNewer(lastVersion, next);
        if (!transient) {
          found = { kind: 'version', direction: 'down', from: lastVersion, to: v, at: new Date(r.at).toISOString(), ...outageOf(rows, i) };
        }
      }
    }
    if (v && !transient) lastVersion = v;

    const p = rows[i - 1];
    if (!p || !p.host || !r.host || p.host === r.host) continue;
    const up = Number(r.uptime);
    if (!Number.isFinite(up) || up >= ROLLING_RESTART_UPTIME_S) continue;
    const startedAtMs = Date.parse(new Date(r.at).toISOString()) - up * 1000;
    const startedAt = new Date(startedAtMs).toISOString();
    // A version change found at the same hand-over says more; keep it.
    if (found && (found.kind === 'version' || found.kind === 'downgrade') && Math.abs(Date.parse(found.at) - startedAtMs) < 2 * 3600 * 1000) continue;
    const ver = v || lastVersion;
    // A tier change hands the primary over several times (each member restarts
    // in turn, and the primary moves each time). A hand-over whose member was
    // restarted within ROLLING_STEP_GAP_MS of the last one coming back belongs
    // to the same change: keep when that began, and stretch it to this one.
    const outage = outageOf(rows, i);
    const same = found && found.kind === 'restart' && found.backAt && startedAtMs - Date.parse(found.backAt) < ROLLING_STEP_GAP_MS;
    const at = same ? found.at : startedAt;
    const downAt = same ? found.downAt : outage.downAt;
    found = {
      kind: 'restart',
      direction: restartDirection(rows, i, Date.parse(at)),
      from: ver,
      to: ver,
      at,
      downAt,
      backAt: outage.backAt,
      downMinutes: minutesBetween(downAt, outage.backAt),
    };
  }
  if (!found) return null;
  const until = new Date(Date.parse(found.at) + UPGRADE_FLAG_HOURS * 3600 * 1000).toISOString();
  const verb = found.direction === 'down' ? 'Downgraded' : 'Upgraded';
  const label =
    found.kind === 'version'
      ? `${verb} ${found.from} → ${found.to}`
      : `${verb} (rolling restart${found.to ? `, ${found.to}` : ''})`;
  const { downAt, backAt, downMinutes, ...rest } = found;
  return {
    ...rest,
    label,
    until,
    // How long the change took: last reading before it → first on the new primary / tier.
    changeFrom: downAt,
    changeTo: backAt,
    changeMinutes: downMinutes,
    // How long the cluster was actually down inside that (null = not recorded).
    ...downtimeOf(rows, failures, msOf(downAt), msOf(backAt)),
  };
}

async function getExecuted({ clusterKey, hours }) {
  if (clusterKey === 'unassigned') throw ApiError.badRequest('Executed queries are read per cluster');
  const h = hours === undefined || hours === '' ? DEFAULT_HOURS : Number(hours);
  if (!Number.isFinite(h) || h <= 0 || h > MAX_HOURS) {
    throw ApiError.badRequest(`hours must be between 1 and ${MAX_HOURS}`);
  }

  const inScope = clusters.clusters.filter((c) => !clusterKey || c.key === clusterKey);
  const byCluster = await Promise.all(
    inScope.map(async (c) => ({ ...(await windowFor(c, h)), upgrade: await upgradeOf(c) }))
  );

  const totals = emptyTotals();
  const counted = byCluster.filter((c) => c.totals);
  counted.forEach((c) => addInto(totals, c.totals));
  const o = totals.opcounters;
  const total = counted.length
    ? ['query', 'insert', 'update', 'delete', 'getmore'].reduce((n, k) => n + (o[k] || 0), 0)
    : null;

  for (const c of byCluster) {
    if (c.totals) {
      const co = c.totals.opcounters;
      c.total = ['query', 'insert', 'update', 'delete', 'getmore'].reduce((n, k) => n + (co[k] || 0), 0);
    } else c.total = null;
  }

  return {
    data: { hours: h, total, totals: counted.length ? totals : null, byCluster },
    meta: {
      sampleEveryMinutes: SAMPLE_EVERY_MS / 60000,
      collecting: byCluster.some((c) => c.ok && c.collecting),
      coveredHours: counted.length ? Math.min(...counted.map((c) => c.coveredHours)) : 0,
      failed: byCluster.filter((c) => !c.ok).map((c) => ({ cluster: c.key, error: c.error })),
      collectedAt: new Date().toISOString(),
    },
  };
}

/*
 * Trends: the same stored readings, turned into a time series for the
 * dashboard's charts. Each pair of consecutive readings gives one interval;
 * intervals are grouped into at most TREND_POINTS buckets across the window.
 * A bucket with no interval (the sampler was down, the cluster unreachable)
 * comes back null, so the chart shows a gap instead of drawing through it.
 */
const TREND_POINTS = 144;
const TREND_OPS = ['query', 'insert', 'update', 'delete', 'getmore', 'command'];

function emptyBucket() {
  return {
    seconds: 0,
    ops: Object.fromEntries(TREND_OPS.map((k) => [k, null])),
    collectionScans: null,
    readsMicros: 0,
    readsOps: 0,
    writesMicros: 0,
    writesOps: 0,
    hasLatency: false,
    connections: null,
    connectionsLimit: null,
    cachePercent: null,
    dirtyPercent: null,
  };
}

function addTo(obj, key, d) {
  if (d !== null && d !== undefined) obj[key] = (obj[key] || 0) + d;
}

/** GET /dashboard/dba/trends?cluster&hours -> one cluster's series over the window. */
async function getTrends({ clusterKey, hours }) {
  const h = hours === undefined || hours === '' ? 24 : Number(hours);
  if (!Number.isFinite(h) || h <= 0 || h > MAX_HOURS) {
    throw ApiError.badRequest(`hours must be between 1 and ${MAX_HOURS}`);
  }
  // One cluster only: answering "all" with the first cluster's series would mislabel it.
  const cluster = clusterKey ? clusters.clusters.find((c) => c.key === clusterKey) : null;
  if (!cluster) throw ApiError.badRequest('Trends are read for one cluster: pass ?cluster=<key>');

  const end = Date.now();
  const start = end - h * 3600 * 1000;
  // Never narrower than the sampling interval: a bucket with no reading in it
  // would otherwise be a gap that is only an artefact of the bucketing.
  const bucketMs = Math.max(SAMPLE_EVERY_MS, Math.ceil((end - start) / TREND_POINTS));
  const count = Math.ceil((end - start) / bucketMs);
  const buckets = Array.from({ length: count }, emptyBucket);

  let stored = [];
  try {
    stored = await OpCounterSample.find({ cluster: cluster.key, at: { $gte: new Date(start - SAMPLE_EVERY_MS * 2) } })
      .sort({ at: 1 })
      .lean();
  } catch {
    stored = [];
  }
  let now = null;
  let error = null;
  try {
    now = await readNow(cluster);
  } catch (err) {
    error = err.message;
  }
  const readings = now ? [...stored, now] : stored;

  // A pair further apart than this spans an outage; it adds nothing.
  const maxGapMs = SAMPLE_EVERY_MS * 3;
  for (let i = 1; i < readings.length; i += 1) {
    const a = readings[i - 1];
    const b = readings[i];
    const at = new Date(b.at).getTime();
    const gapMs = at - new Date(a.at).getTime();
    if (at < start || gapMs <= 0 || gapMs > maxGapMs) continue;
    const restarted = a.uptime !== null && b.uptime !== null && b.uptime < a.uptime;
    const bucket = buckets[Math.min(count - 1, Math.floor((at - start) / bucketMs))];

    bucket.seconds += gapMs / 1000;
    for (const k of TREND_OPS) addTo(bucket.ops, k, delta(a.opcounters?.[k], b.opcounters?.[k], restarted));
    const scans = delta(a.scanned?.collectionScans, b.scanned?.collectionScans, restarted);
    if (scans !== null) bucket.collectionScans = (bucket.collectionScans || 0) + scans;

    const lat = (micros, ops) => {
      const dm = delta(a.latency?.[micros], b.latency?.[micros], restarted);
      const dOps = delta(a.latency?.[ops], b.latency?.[ops], restarted);
      if (dm === null || dOps === null) return;
      bucket[micros] += dm;
      bucket[ops] += dOps;
      bucket.hasLatency = true;
    };
    lat('readsMicros', 'readsOps');
    lat('writesMicros', 'writesOps');

    // Levels: the highest connection count and cache fill seen in the bucket,
    // so a short spike is not averaged away.
    const conn = b.connections?.current;
    if (conn !== null && conn !== undefined) {
      bucket.connections = Math.max(bucket.connections ?? 0, conn);
      if (b.connections.available !== null && b.connections.available !== undefined) {
        bucket.connectionsLimit = conn + b.connections.available;
      }
    }
    const used = b.cache?.usedBytes;
    const max = b.cache?.maxBytes;
    if (used !== null && used !== undefined && max) {
      bucket.cachePercent = Math.max(bucket.cachePercent ?? 0, (used / max) * 100);
      const dirty = b.cache?.dirtyBytes;
      if (dirty !== null && dirty !== undefined) bucket.dirtyPercent = Math.max(bucket.dirtyPercent ?? 0, (dirty / max) * 100);
    }
  }

  const round = (v, p = 100) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * p) / p);
  const points = buckets.map((b, i) => {
    const at = new Date(start + (i + 1) * bucketMs).toISOString();
    if (!b.seconds) return { at, empty: true };
    const perSec = (v) => (v === null ? null : round(v / b.seconds));
    return {
      at,
      ops: Object.fromEntries(TREND_OPS.map((k) => [k, perSec(b.ops[k])])),
      collectionScans: perSec(b.collectionScans),
      // No operation of a kind is "nothing to time", not zero latency.
      readLatencyMs: b.hasLatency && b.readsOps > 0 ? round(b.readsMicros / b.readsOps / 1000) : null,
      writeLatencyMs: b.hasLatency && b.writesOps > 0 ? round(b.writesMicros / b.writesOps / 1000) : null,
      connections: b.connections,
      connectionsLimit: b.connectionsLimit,
      cachePercent: round(b.cachePercent, 10),
      dirtyPercent: round(b.dirtyPercent, 10),
    };
  });

  return {
    data: { cluster: { key: cluster.key, label: cluster.label }, hours: h, bucketMinutes: round(bucketMs / 60000, 10), points },
    meta: {
      sampleEveryMinutes: SAMPLE_EVERY_MS / 60000,
      readings: readings.length,
      firstReadingAt: readings[0] ? new Date(readings[0].at).toISOString() : null,
      error,
      collectedAt: new Date().toISOString(),
    },
  };
}

let timer = null;
let firstRun = null;

/** Start sampling. Called once at server start. */
function start() {
  if (timer) return;
  if (String(process.env.OPCOUNTER_SAMPLING || 'true').toLowerCase() === 'false') {
    // eslint-disable-next-line no-console
    console.log('[opcounters] Off — OPCOUNTER_SAMPLING=false');
    return;
  }
  timer = setInterval(sampleAll, SAMPLE_EVERY_MS);
  timer.unref();
  // Once the cluster connections have had a moment to come up.
  firstRun = setTimeout(sampleAll, 45 * 1000);
  firstRun.unref();
  // eslint-disable-next-line no-console
  console.log(`[opcounters] Sampling serverStatus counters every ${SAMPLE_EVERY_MS / 60000} min`);
}

function stop() {
  if (timer) clearInterval(timer);
  if (firstRun) clearTimeout(firstRun);
  timer = null;
  firstRun = null;
}

module.exports = { start, stop, sampleAll, getExecuted, getTrends, upgradeOf, _sumWindow: sumWindow, _windowOf: windowOf, _findUpgrade: findUpgrade };
