'use strict';

const clusters = require('../config/clusters');
const { runWithCluster, activeCluster, activeDataConnection } = require('../config/clusterConnections');
const indexService = require('./indexService');
const longQueryService = require('./longQueryService');
const OptimizationActivity = require('../models/OptimizationActivity');
const ApiError = require('../utils/ApiError');
const auditService = require('./auditService');

/**
 * Slow queries as MongoDB's profiler saw them, grouped into query shapes.
 *
 * Strictly read-only. Each database's `system.profile` is read with a bounded
 * find, and the profiling level is read with `{ profile: -1 }`, which reports
 * the setting without changing it. Nothing here turns the profiler on: that
 * costs the customer's server, and is a decision for whoever runs it.
 *
 * One slow database must not sink the panel, so every database is read with
 * its own time limit, and a failure is reported in `sources` next to the ones
 * that worked rather than failing the request.
 */

const DEFAULT_MIN_MS = 100;
const PER_DB_DOC_CAP = 5000;
const PER_DB_TIMEOUT_MS = 8000;
// Databases read at once per cluster. Clusters themselves run in parallel.
const DB_CONCURRENCY = 8;

/** Run `worker` over `items`, at most `limit` at a time. */
async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await worker(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The grouping key for one profile entry. queryHash identifies a query shape
 * across executions; planCacheKey is the next best; failing both, the
 * namespace, operation and the fields the filter uses — the same fields the
 * long query's subject names, so one shape is one group.
 */
function groupKeyOf(doc, parsed) {
  if (doc.queryHash) return { key: `h:${doc.queryHash}`, queryHash: doc.queryHash };
  if (doc.planCacheKey) return { key: `p:${doc.planCacheKey}`, queryHash: null };
  const shape = parsed ? longQueryService.describe(parsed) : `${doc.op} ${doc.ns}`;
  return { key: `s:${doc.ns}|${doc.op}|${shape}`, queryHash: null };
}

/*
 * Office hours. A cluster with `slowHours` (config/clusters.js, e.g. Colston and
 * Kamdhenu: 9 AM – 5 PM India time) counts a slow run only when its log or
 * profile time (when it finished) is inside those hours on the wall clock of
 * its time zone; batch jobs at night
 * are left out of every slow query figure and list. Without `slowHours`, all day.
 */
const clockFormats = new Map();
function minutesOfDay(ms, timeZone) {
  let f = clockFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    clockFormats.set(timeZone, f);
  }
  const parts = f.formatToParts(new Date(ms));
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  return get('hour') * 60 + get('minute');
}

/** True when a run at `when` (ms, Date or ISO string) counts on this cluster. */
function inSlowHours(cluster, when) {
  const hours = cluster?.slowHours;
  if (!hours) return true;
  const ms = when instanceof Date ? when.getTime() : typeof when === 'number' ? when : Date.parse(when);
  // A run with no readable time cannot be shown to be inside the hours.
  if (!Number.isFinite(ms)) return false;
  const m = minutesOfDay(ms, hours.timeZone);
  return m >= hours.from && m < hours.to;
}

/** Read one database's profile. Never throws: the error goes into its source row. */
async function readDatabase(client, cluster, database, { start, end, minMs }) {
  const source = { cluster: cluster.key, database, profilingLevel: null, slowms: null, ok: false, error: null };
  try {
    const db = client.db(database);
    const status = await withTimeout(db.command({ profile: -1 }), PER_DB_TIMEOUT_MS, database);
    source.profilingLevel = status.was;
    source.slowms = status.slowms ?? null;

    const filter = { millis: { $gte: minMs }, ns: { $not: /\.system\./ } };
    if (start || end) {
      filter.ts = {};
      if (start) filter.ts.$gte = start;
      if (end) filter.ts.$lte = end;
    }
    const read = await db
      .collection('system.profile')
      .find(filter, { maxTimeMS: PER_DB_TIMEOUT_MS })
      .sort({ ts: -1 })
      .limit(PER_DB_DOC_CAP)
      .toArray();
    const docs = cluster.slowHours ? read.filter((d) => inSlowHours(cluster, d.ts)) : read;
    source.ok = true;
    source.scanned = read.length;
    source.capped = read.length === PER_DB_DOC_CAP;
    if (cluster.slowHours) {
      source.slowHours = cluster.slowHours.label;
      source.outsideHours = read.length - docs.length;
    }
    return { source, docs };
  } catch (err) {
    source.error = err.message;
    return { source, docs: [] };
  }
}

/** Every database on one cluster's data server, read under that cluster. */
function readCluster(cluster, scope) {
  return runWithCluster(cluster.key, async () => {
    let databases;
    try {
      databases = scope.database
        ? [{ name: scope.database }]
        : await withTimeout(indexService.listDatabases(), PER_DB_TIMEOUT_MS, `${cluster.label} database list`);
    } catch (err) {
      return [{ cluster, source: { cluster: cluster.key, database: null, profilingLevel: null, slowms: null, ok: false, error: err.message }, docs: [] }];
    }
    const client = activeDataConnection().getClient();
    return mapLimit(databases, DB_CONCURRENCY, async ({ name }) => ({
      cluster,
      ...(await readDatabase(client, cluster, name, scope)),
    }));
  });
}

/** Fold profile entries into groups. */
function groupEntries(results) {
  const groups = new Map();
  for (const { cluster, docs } of results) {
    for (const doc of docs) {
      let parsed = null;
      try {
        parsed = longQueryService.parseOp(doc);
      } catch {
        // An entry the parser cannot place (no collection) still counts.
      }
      const { key, queryHash } = groupKeyOf(doc, parsed);
      const fullKey = `${cluster.key}|${key}`;
      let g = groups.get(fullKey);
      if (!g) {
        const [database, ...rest] = String(doc.ns || '').split('.');
        g = {
          queryHash,
          cluster: { key: cluster.key, label: cluster.label },
          database: parsed ? parsed.databaseName : database,
          collection: parsed ? parsed.collectionName : rest.join('.'),
          op: parsed ? parsed.operation : doc.op,
          shape: parsed ? longQueryService.describe(parsed) : `${doc.op} ${doc.ns}`,
          count: 0,
          totalMs: 0,
          maxMs: 0,
          docsExamined: 0,
          keysExamined: 0,
          returned: 0,
          firstSeen: doc.ts,
          lastSeen: doc.ts,
          planSummary: doc.planSummary || '',
          sampleOp: doc,
        };
        groups.set(fullKey, g);
      }
      const ms = Number(doc.millis) || 0;
      g.count += 1;
      g.totalMs += ms;
      g.docsExamined += Number(doc.docsExamined) || 0;
      g.keysExamined += Number(doc.keysExamined) || 0;
      g.returned += Number(doc.nreturned) || 0;
      if (doc.ts < g.firstSeen) g.firstSeen = doc.ts;
      if (doc.ts > g.lastSeen) g.lastSeen = doc.ts;
      if (ms >= g.maxMs) {
        // The slowest run is the sample: it is the one worth recording.
        g.maxMs = ms;
        g.sampleOp = doc;
        g.planSummary = doc.planSummary || g.planSummary;
      }
    }
  }
  return [...groups.values()];
}

const avg = (sum, n) => (n ? Math.round(sum / n) : 0);

/**
 * Which shapes are already on the board, keyed `${clusterKey}|${queryHash}`.
 * Matched by queryHash within the cluster; a group without one cannot be
 * matched and reads as untracked.
 */
async function trackedLookup(groups) {
  const hashes = [...new Set(groups.map((g) => g.queryHash).filter(Boolean))];
  const trackedRows = hashes.length
    ? await OptimizationActivity.find({
        activityType: 'LONG_QUERY',
        status: { $ne: 'IGNORED' },
        'subjectDetail.queryHash': { $in: hashes },
      })
        .select('_id status cluster subjectDetail.queryHash timestamp')
        .sort({ timestamp: -1 })
        .lean()
    : [];
  const trackedBy = new Map();
  for (const row of trackedRows) {
    const k = `${row.cluster}|${row.subjectDetail.queryHash}`;
    if (!trackedBy.has(k)) trackedBy.set(k, { _id: String(row._id), status: row.status });
  }
  return trackedBy;
}

/**
 * GET /dashboard/dba/slow-queries
 *
 * `source` picks where the slow runs are read from, as for getCollscanStats:
 *   log       (default) each cluster's getLog buffer — works with profiling off,
 *             but holds only the server's recent past.
 *   profiler  every database's system.profile — only where profiling is on.
 */
async function getSlowQueries({ clusterKey, start, end, minMs, search, tracked, database, page = 1, limit = 20, source = 'log' }) {
  const min = minMs === undefined || minMs === '' ? DEFAULT_MIN_MS : Number(minMs);
  if (!Number.isFinite(min) || min < 0) throw ApiError.badRequest('minMs must be a non-negative number');
  const from = source || 'log';
  if (from !== 'log' && from !== 'profiler') throw ApiError.badRequest('source must be log or profiler');
  const trackedFilter = tracked === undefined || tracked === '' ? null : String(tracked).toLowerCase();
  if (trackedFilter !== null && trackedFilter !== 'true' && trackedFilter !== 'false') {
    throw ApiError.badRequest('tracked must be true or false');
  }
  // Unassigned activity has no cluster to read a profiler from.
  if (clusterKey === 'unassigned') throw ApiError.badRequest('Slow queries are read per cluster');

  const scope = { start, end, minMs: min, database: database ? String(database) : null };
  const inScope = clusters.clusters.filter((c) => !clusterKey || c.key === clusterKey);

  const perCluster = await Promise.all(
    inScope.map((c) => (from === 'log' ? readClusterLog(c, scope) : readCluster(c, scope)))
  );
  let results = perCluster.flat();
  // The log covers the whole server; narrow it to the database asked for.
  if (from === 'log' && scope.database) {
    results = results.map((r) => ({ ...r, rows: r.rows.filter((row) => row.database === scope.database) }));
  }
  let groups = from === 'log' ? groupLogRows(results) : groupEntries(results);
  const trackedBy = await trackedLookup(groups);
  const iso = (t) => (t ? new Date(t).toISOString() : null);

  groups = groups.map((g) => ({
    queryHash: g.queryHash,
    cluster: g.cluster,
    database: g.database,
    collection: g.collection,
    op: g.op,
    shape: g.shape,
    count: g.count,
    avgMs: avg(g.totalMs, g.count),
    maxMs: g.maxMs,
    totalMs: g.totalMs,
    lastSeen: iso(g.lastSeen),
    // The log groups keep only the latest run time.
    firstSeen: iso(g.firstSeen),
    avgDocsExamined: avg(g.docsExamined, g.count),
    avgKeysExamined: avg(g.keysExamined, g.count),
    avgReturned: avg(g.returned, g.count),
    planSummary: g.planSummary,
    collscan: /COLLSCAN/.test(g.planSummary),
    sampleOp: g.sampleOp,
    tracked: g.queryHash ? trackedBy.get(`${g.cluster.key}|${g.queryHash}`) || null : null,
  }));

  if (search && String(search).trim()) {
    const needle = String(search).trim().toLowerCase();
    groups = groups.filter((g) =>
      [g.shape, g.database, g.collection, g.queryHash, g.planSummary].some((v) =>
        String(v || '').toLowerCase().includes(needle)
      )
    );
  }

  const summary = {
    groups: groups.length,
    executions: groups.reduce((n, g) => n + g.count, 0),
    collscanGroups: groups.filter((g) => g.collscan).length,
    untrackedGroups: groups.filter((g) => !g.tracked).length,
  };

  if (trackedFilter !== null) {
    const want = trackedFilter === 'true';
    groups = groups.filter((g) => Boolean(g.tracked) === want);
  }
  groups.sort((a, b) => b.totalMs - a.totalMs);

  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 20));
  const total = groups.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const current = Math.min(Math.max(1, Number(page) || 1), totalPages);

  return {
    data: groups.slice((current - 1) * safeLimit, current * safeLimit),
    meta: {
      page: current,
      limit: safeLimit,
      total,
      totalPages,
      hasNextPage: current < totalPages,
      hasPrevPage: current > 1,
    },
    summary: { ...summary, source: from },
    sources: results.map((r) => r.source),
  };
}

const TOP_COLLECTIONS = 10;
const TOP_SHAPES = 5;

/**
 * GET /dashboard/dba/collscan-stats
 *
 * Collection scans among the slow queries in scope, read from one of two
 * places:
 *
 *   log       (default) each cluster's getLog buffer — the slow-query lines
 *             mongod writes with no setting changed, but only its recent past.
 *   profiler  every database's system.profile, the same read getSlowQueries
 *             makes — a longer history, but only where profiling is on.
 *
 * A shape counts as a scan when its slowest run's plan was one, which is the
 * plan the Slow queries panel shows for it.
 *
 * The answer is the one a DBA acts on: how much of the slow work is scans,
 * which collections they hit, and which shapes nobody has picked up yet.
 */
async function getCollscanStats({ clusterKey, start, end, minMs, source = 'log' }) {
  const min = minMs === undefined || minMs === '' ? DEFAULT_MIN_MS : Number(minMs);
  if (!Number.isFinite(min) || min < 0) throw ApiError.badRequest('minMs must be a non-negative number');
  if (clusterKey === 'unassigned') throw ApiError.badRequest('Collection scans are read per cluster');
  const from = source || 'log';
  if (from !== 'log' && from !== 'profiler') throw ApiError.badRequest('source must be log or profiler');

  const { all, scans, trackedOf, results } = await readCollscanGroups({
    clusterKey,
    start,
    end,
    minMs: min,
    source: from,
  });

  const sum = (rows, field) => rows.reduce((n, g) => n + g[field], 0);
  const slowExecutions = sum(all, 'count');
  const slowMs = sum(all, 'totalMs');
  const scanExecutions = sum(scans, 'count');
  const scanMs = sum(scans, 'totalMs');
  const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

  const byCollection = new Map();
  const byCluster = new Map();
  for (const g of scans) {
    const ck = `${g.cluster.key}|${g.database}.${g.collection}`;
    const c = byCollection.get(ck) || {
      cluster: g.cluster,
      database: g.database,
      collection: g.collection,
      shapes: 0,
      executions: 0,
      totalMs: 0,
      maxMs: 0,
      docsExamined: 0,
      untrackedShapes: 0,
    };
    c.shapes += 1;
    c.executions += g.count;
    c.totalMs += g.totalMs;
    c.maxMs = Math.max(c.maxMs, g.maxMs);
    c.docsExamined += g.docsExamined;
    if (!trackedOf(g)) c.untrackedShapes += 1;
    byCollection.set(ck, c);

    const k = byCluster.get(g.cluster.key) || { ...g.cluster, shapes: 0, executions: 0, totalMs: 0 };
    k.shapes += 1;
    k.executions += g.count;
    k.totalMs += g.totalMs;
    byCluster.set(g.cluster.key, k);
  }

  const collections = [...byCollection.values()].sort((a, b) => b.totalMs - a.totalMs);
  const topShapes = [...scans]
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, TOP_SHAPES)
    .map((g) => ({
      queryHash: g.queryHash,
      cluster: g.cluster,
      database: g.database,
      collection: g.collection,
      op: g.op,
      shape: g.shape,
      count: g.count,
      avgMs: avg(g.totalMs, g.count),
      maxMs: g.maxMs,
      totalMs: g.totalMs,
      avgDocsExamined: avg(g.docsExamined, g.count),
      avgReturned: avg(g.returned, g.count),
      lastSeen: g.lastSeen ? new Date(g.lastSeen).toISOString() : null,
      tracked: trackedOf(g),
    }));

  const sources = results.map((r) => r.source);
  return {
    data: {
      totals: {
        slowShapes: all.length,
        slowExecutions,
        collscanShapes: scans.length,
        collscanExecutions: scanExecutions,
        collscanUntrackedShapes: scans.filter((g) => !trackedOf(g)).length,
        collscanCollections: collections.length,
        collscanTotalMs: scanMs,
        collscanAvgMs: avg(scanMs, scanExecutions),
        collscanDocsExamined: sum(scans, 'docsExamined'),
        collscanReturned: sum(scans, 'returned'),
        // Null, not 0, when there were no slow queries at all to be a share of.
        executionSharePct: pct(scanExecutions, slowExecutions),
        timeSharePct: pct(scanMs, slowMs),
      },
      byCluster: [...byCluster.values()].sort((a, b) => b.totalMs - a.totalMs),
      topCollections: collections.slice(0, TOP_COLLECTIONS),
      topShapes,
    },
    meta: {
      source: from,
      minMs: min,
      // What was read: databases for the profiler, clusters for the log.
      unit: from === 'log' ? 'cluster' : 'database',
      read: sources.filter((s) => s.ok).length,
      failed: sources.filter((s) => !s.ok).map((s) => ({ cluster: s.cluster, database: s.database || null, error: s.error })),
      // Profiler only: a database answering with level 0 has nothing to give.
      profiling: from === 'profiler' ? sources.filter((s) => s.ok && s.profilingLevel).length : null,
      // Log buffers that have wrapped, or profiles read only up to the cap.
      capped: sources.filter((s) => s.capped).length,
    },
  };
}

/**
 * The grouped slow queries of one window, and which of them scanned.
 *
 * Shared by the COLLSCAN summary and the dashboard insights so the two can
 * never be counted differently. The groups are returned whole, and `trackedOf`
 * answers for every group, scanning or not — the insights count untracked slow
 * queries too.
 */
async function readCollscanGroups({ clusterKey, start, end, minMs, source }) {
  const scope = { start, end, minMs, database: null };
  const inScope = clusters.clusters.filter((c) => !clusterKey || c.key === clusterKey);
  const results = (
    await Promise.all(
      inScope.map((c) => (source === 'log' ? readClusterLog(c, scope) : readCluster(c, scope)))
    )
  ).flat();

  const all = source === 'log' ? groupLogRows(results) : groupEntries(results);
  const scans = all.filter((g) => /COLLSCAN/.test(g.planSummary));
  const trackedBy = await trackedLookup(all);
  const trackedOf = (g) => (g.queryHash ? trackedBy.get(`${g.cluster.key}|${g.queryHash}`) || null : null);

  return { all, scans, trackedOf, results };
}

/**
 * GET /dashboard/dba/slow-log?from&to&cluster&minMs&limit
 *
 * Every slow query shape in each cluster's server log (not only scans), with
 * the run / average / slowest / total figures the dashboard's slow query log
 * shows, and the top shapes by total time. Read-only, one getLog per cluster.
 */
async function getSlowLog({ clusterKey, start, end, minMs, limit = 20 }) {
  const min = minMs === undefined || minMs === '' ? DEFAULT_MIN_MS : Number(minMs);
  if (!Number.isFinite(min) || min < 0) throw ApiError.badRequest('minMs must be a non-negative number');
  if (clusterKey === 'unassigned') throw ApiError.badRequest('The slow query log is read per cluster');

  const { all, trackedOf, results } = await readCollscanGroups({ clusterKey, start, end, minMs: min, source: 'log' });
  const runs = all.reduce((n, g) => n + g.count, 0);
  const totalMs = all.reduce((n, g) => n + g.totalMs, 0);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const sources = results.map((r) => r.source);

  return {
    data: {
      thresholdMs: min,
      runs,
      different: all.length,
      avgMs: runs ? avg(totalMs, runs) : null,
      maxMs: all.length ? Math.max(...all.map((g) => g.maxMs)) : null,
      totalMs,
      collscanShapes: all.filter((g) => /COLLSCAN/.test(g.planSummary)).length,
      queries: [...all]
        .sort((a, b) => b.totalMs - a.totalMs)
        .slice(0, safeLimit)
        .map((g) => ({
          queryHash: g.queryHash,
          cluster: g.cluster,
          database: g.database,
          collection: g.collection,
          op: g.op,
          shape: g.shape,
          planSummary: g.planSummary,
          collscan: /COLLSCAN/.test(g.planSummary),
          runs: g.count,
          avgMs: avg(g.totalMs, g.count),
          maxMs: g.maxMs,
          totalMs: g.totalMs,
          avgDocsExamined: avg(g.docsExamined, g.count),
          avgKeysExamined: avg(g.keysExamined, g.count),
          avgReturned: avg(g.returned, g.count),
          lastSeen: g.lastSeen ? new Date(g.lastSeen).toISOString() : null,
          tracked: Boolean(trackedOf(g)),
          // The whole query of the slowest run (filter, pipeline, sort…), for
          // the list's View button. Session fields are stripped; null if the
          // log line carried no command.
          command: (() => {
            try {
              return longQueryService.fullCommand(g.sampleOp);
            } catch {
              return null;
            }
          })(),
        })),
    },
    meta: {
      read: sources.filter((s) => s.ok).length,
      failed: sources.filter((s) => !s.ok).map((s) => ({ cluster: s.cluster, error: s.error })),
      capped: sources.filter((s) => s.capped).length,
      // Clusters counted only in office hours, and how many runs fell outside them.
      slowHours: sources
        .filter((s) => s.slowHours)
        .map((s) => ({ cluster: s.cluster, hours: s.slowHours, outsideHours: s.outsideHours || 0 })),
    },
  };
}

/** One cluster's getLog slow-query lines inside [start, end]. Never throws. */
function readClusterLog(cluster, { start, end, minMs }) {
  return runWithCluster(cluster.key, async () => {
    // runWithCluster falls back to the default connection for a cluster that
    // is not connected — which would report another server's log as this one's.
    const client = activeCluster()?.key === cluster.key ? activeDataConnection()?.getClient() : null;
    if (!client) {
      return { cluster, source: { cluster: cluster.key, ok: false, error: 'Cluster is not connected' }, rows: [] };
    }
    const { source, rows } = await readLoggedOps(client, minMs, Number.MAX_SAFE_INTEGER);
    const lo = start ? new Date(start).getTime() : -Infinity;
    const hi = end ? new Date(end).getTime() : Infinity;
    const inRange = rows.filter((r) => {
      const t = r.ts ? Date.parse(r.ts) : NaN;
      return Number.isFinite(t) ? t >= lo && t <= hi : !start && !end;
    });
    // Office hours, for a cluster that has them (see inSlowHours).
    const counted = cluster.slowHours ? inRange.filter((r) => inSlowHours(cluster, r.ts)) : inRange;
    const hoursNote = cluster.slowHours
      ? { slowHours: cluster.slowHours.label, outsideHours: inRange.length - counted.length }
      : {};
    return { cluster, source: { cluster: cluster.key, ...source, ...hoursNote }, rows: counted };
  }).catch((err) => ({ cluster, source: { cluster: cluster.key, ok: false, error: err.message }, rows: [] }));
}

/**
 * Log rows folded into the same group shape groupEntries builds, so one
 * summary serves both sources. readLoggedOps has already parsed each line.
 */
function groupLogRows(results) {
  const groups = new Map();
  for (const { cluster, rows } of results) {
    for (const row of rows) {
      const key = `${cluster.key}|${row.queryHash || row.shape}`;
      let g = groups.get(key);
      if (!g) {
        g = {
          queryHash: row.queryHash || '',
          cluster: { key: cluster.key, label: cluster.label },
          database: row.database,
          collection: row.collection,
          op: row.op,
          shape: row.shape,
          count: 0,
          totalMs: 0,
          maxMs: 0,
          docsExamined: 0,
          keysExamined: 0,
          returned: 0,
          lastSeen: 0,
          planSummary: row.planSummary,
          // The slowest execution's own log entry, so an index can be
          // recommended from the query that actually ran. groupEntries keeps
          // the same field for the profiler, which is what lets one report
          // read from either source.
          sampleOp: row.sampleOp,
        };
        groups.set(key, g);
      }
      g.count += 1;
      g.totalMs += row.durationMs;
      g.docsExamined += row.docsExamined;
      g.keysExamined += row.keysExamined;
      g.returned += row.nReturned;
      const t = row.ts ? Date.parse(row.ts) : 0;
      if (t > g.lastSeen) g.lastSeen = t;
      if (row.durationMs >= g.maxMs) {
        g.maxMs = row.durationMs;
        g.planSummary = row.planSummary || g.planSummary;
        g.sampleOp = row.sampleOp || g.sampleOp;
      }
    }
  }
  return [...groups.values()];
}

/**
 * One database's profiler state, read-only: the level from { profile: -1 },
 * and what system.profile holds. Never throws — the error goes on the row.
 */
async function readProfilerStatus(client, cluster, database) {
  const row = {
    cluster: { key: cluster.key, label: cluster.label },
    database,
    profilingLevel: null,
    slowms: null,
    sampleRate: null,
    profileCollection: null,
    lastEntryAt: null,
    ok: false,
    error: null,
  };
  try {
    const db = client.db(database);
    const status = await withTimeout(db.command({ profile: -1 }), PER_DB_TIMEOUT_MS, database);
    row.profilingLevel = status.was;
    row.slowms = status.slowms ?? null;
    row.sampleRate = status.sampleRate ?? null;

    const [info] = await db.listCollections({ name: 'system.profile' }, { nameOnly: false }).toArray();
    if (info) {
      const profile = db.collection('system.profile');
      const [stats] = await profile
        .aggregate([{ $collStats: { storageStats: {} } }], { maxTimeMS: PER_DB_TIMEOUT_MS })
        .toArray()
        .catch(() => []);
      const [newest] = await profile
        .find({}, { projection: { ts: 1 }, maxTimeMS: PER_DB_TIMEOUT_MS })
        .sort({ $natural: -1 })
        .limit(1)
        .toArray();
      row.profileCollection = {
        exists: true,
        capped: Boolean(info.options && info.options.capped),
        sizeBytes: stats && stats.storageStats ? stats.storageStats.size : null,
        maxBytes: (info.options && info.options.size) || (stats && stats.storageStats && stats.storageStats.maxSize) || null,
        count: stats && stats.storageStats ? stats.storageStats.count : await profile.estimatedDocumentCount(),
      };
      row.lastEntryAt = newest && newest.ts ? new Date(newest.ts).toISOString() : null;
    } else {
      row.profileCollection = { exists: false, capped: false, sizeBytes: null, maxBytes: null, count: 0 };
    }
    row.ok = true;
  } catch (err) {
    row.error = err.message;
  }
  return row;
}

/** GET /dashboard/dba/profiler/status */
async function getProfilerStatus({ clusterKey, search }) {
  if (clusterKey === 'unassigned') throw ApiError.badRequest('Profiler status is read per cluster');
  const inScope = clusters.clusters.filter((c) => !clusterKey || c.key === clusterKey);

  const perCluster = await Promise.all(
    inScope.map((cluster) =>
      runWithCluster(cluster.key, async () => {
        let databases;
        try {
          databases = await withTimeout(indexService.listDatabases(), PER_DB_TIMEOUT_MS, `${cluster.label} database list`);
        } catch (err) {
          return [{ cluster: { key: cluster.key, label: cluster.label }, database: null, profilingLevel: null, slowms: null,
            sampleRate: null, profileCollection: null, lastEntryAt: null, ok: false, error: err.message }];
        }
        const client = activeDataConnection().getClient();
        return mapLimit(databases, DB_CONCURRENCY, ({ name }) => readProfilerStatus(client, cluster, name));
      })
    )
  );

  let rows = perCluster.flat();
  if (search && String(search).trim()) {
    const needle = String(search).trim().toLowerCase();
    rows = rows.filter((r) => [r.database, r.cluster.label, r.cluster.key].some((v) => String(v || '').toLowerCase().includes(needle)));
  }

  // Unreadable last, then off before on (off is what needs attention), then name.
  const bucket = (r) => (!r.ok ? 2 : r.profilingLevel > 0 ? 1 : 0);
  rows.sort((a, b) => bucket(a) - bucket(b) || String(a.database).localeCompare(String(b.database)) || a.cluster.key.localeCompare(b.cluster.key));

  const summary = {
    databases: rows.length,
    on: rows.filter((r) => r.ok && r.profilingLevel > 0).length,
    off: rows.filter((r) => r.ok && !(r.profilingLevel > 0)).length,
    unreadable: rows.filter((r) => !r.ok).length,
  };
  return { data: rows, summary };
}

/**
 * POST /dashboard/dba/profiler/level — turn one database's profiler on (level 1,
 * operations slower than slowms) or off (level 0). Level 2, every operation,
 * is refused: on a production database it writes a profile entry per query.
 * The only write this service makes to a customer's server; the caller checks
 * the user is an administrator and the change goes on the audit trail.
 */
async function setProfilerLevel({ clusterKey, database, level, slowms, reason, user, req }) {
  const cluster = clusters.clusters.find((c) => c.key === clusterKey);
  if (!cluster) throw ApiError.badRequest('Unknown cluster');
  const name = String(database || '').trim();
  if (!name || /[/\\. "$]/.test(name)) throw ApiError.badRequest('A valid database name is required');
  if (['admin', 'local', 'config'].includes(name)) throw ApiError.badRequest(`Profiling cannot be changed on the ${name} database`);
  const lvl = Number(level);
  if (lvl !== 0 && lvl !== 1) throw ApiError.badRequest('level must be 0 (off) or 1 (slow operations only)');
  const ms = Number(slowms);
  if (lvl === 1 && (!Number.isInteger(ms) || ms < 10 || ms > 60000)) {
    throw ApiError.badRequest('slowms must be a whole number between 10 and 60000');
  }
  const why = String(reason || '').trim();
  if (why.length < 5) throw ApiError.badRequest('A reason of at least 5 characters is required');

  return runWithCluster(cluster.key, async () => {
    if (activeCluster()?.key !== cluster.key) throw new ApiError(503, `${cluster.label} is not connected`);
    const client = activeDataConnection().getClient();
    const db = client.db(name);
    const before = await readProfilerStatus(client, cluster, name);
    if (!before.ok) throw new ApiError(502, `Could not read the profiler of ${name}: ${before.error}`);

    const command = lvl === 1 ? { profile: 1, slowms: ms } : { profile: 0 };
    try {
      await withTimeout(db.command(command), PER_DB_TIMEOUT_MS, `profile on ${name}`);
    } catch (err) {
      if (err.code === 13 || /not authori[sz]ed|Unauthorized/i.test(err.message || '')) {
        throw ApiError.forbidden(`The database user of ${cluster.label} may not change profiling (needs the dbAdmin role on ${name})`);
      }
      throw new ApiError(502, `Could not change profiling on ${name}: ${err.message}`);
    }
    const current = await readProfilerStatus(client, cluster, name);

    await auditService.record({
      action: 'PROFILE',
      index: { _id: null, indexName: '' },
      user,
      previousValues: { profilingLevel: before.profilingLevel, slowms: before.slowms },
      newValues: { profilingLevel: current.profilingLevel, slowms: current.slowms },
      details: `Profiler on ${cluster.label} ${name} ${lvl === 1 ? `turned on for operations slower than ${ms} ms` : 'turned off'} — ${why}`,
      mongoCommand: `db.getSiblingDB(${JSON.stringify(name)}).runCommand(${JSON.stringify(command)})`,
      req,
    });

    return { previous: before, current };
  });
}

/* ------------------------------------------------------------------ *
 * Slow operations right now, for the monitor page.
 *
 * getSlowQueries above answers "what has been slow", out of system.profile,
 * across every database — thorough, and far too heavy for a page that polls.
 * This answers "what is slow this second" from two sources that need no
 * setting changed on the customer's server:
 *
 *   - $currentOp, the operations running at this instant.
 *   - getLog: 'global', the slow-query lines mongod already writes for
 *     anything over 100 ms. It is the server's own ring buffer, so it holds
 *     only the recent past and says so via `sources.log.capped`.
 *
 * Both are read on the cluster the session is already pinned to, and both are
 * strictly read-only. Neither is allowed to fail the request: a deployment
 * that grants one role and not the other still gets the list it can have,
 * with the reason beside the one it cannot.
 * ------------------------------------------------------------------ */

const SLOW_OPS_DEFAULT_MIN_MS = DEFAULT_MIN_MS;
const SLOW_OPS_MIN_MS_FLOOR = 10;
const SLOW_OPS_MIN_MS_CEILING = 600000;
const SLOW_OPS_DEFAULT_LIMIT = 50;
const SLOW_OPS_MAX_LIMIT = 200;
const SLOW_OPS_TIMEOUT_MS = 8000;

// The structured-log id mongod stamps on a slow-operation line.
const SLOW_QUERY_LOG_ID = 51803;

// Operations that are always running and are never anybody's slow query:
// replication keeping up, a cursor waiting to be asked for more, and the
// monitor's own read of $currentOp.
const INTERNAL_NS = /^(local\.oplog\.|config\.|admin\.\$cmd)/;
const INTERNAL_DESC = /^(ReplBatcher|OplogApplier|NoopWriter|TTLMonitor|WT |ftdc|conn.*checkout)/i;

function clampNumber(value, fallback, min, max, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw ApiError.badRequest(`${label} must be a number`);
  if (n < min || n > max) throw ApiError.badRequest(`${label} must be between ${min} and ${max}`);
  return n;
}

/**
 * A short, redacted summary of a command — `find Orders { erpName, status }`.
 *
 * The full command document carries the values a query was run with, which is
 * customer data; a monitor has no business printing it. The field NAMES are
 * what an operator needs to recognise the query, and they come from the same
 * parser the rest of this file uses, so a running op and a logged one read
 * identically.
 */
function commandSummaryOf(parsed, fallbackOp, fallbackNs) {
  if (parsed) return describeParsed(parsed);
  return `${fallbackOp || 'op'} ${fallbackNs || ''}`.trim().slice(0, 500);
}

function describeParsed(parsed) {
  return longQueryService.describe(parsed);
}

/** parseOp, but a document it cannot place is skipped rather than fatal. */
function parseQuietly(doc) {
  try {
    return longQueryService.parseOp(doc);
  } catch {
    return null;
  }
}

function namespaceParts(ns) {
  const [database, ...rest] = String(ns || '').split('.');
  return { database: database || null, collection: rest.join('.') || null };
}

/** The operations running right now, slower than `minMs` so far. */
async function readRunningOps(client, minMs, limit, { keepRaw = false } = {}) {
  const source = { ok: false, error: null };
  try {
    const cursor = client.db('admin').aggregate(
      [{ $currentOp: { allUsers: true, idleConnections: false } }],
      { maxTimeMS: SLOW_OPS_TIMEOUT_MS }
    );
    const docs = await withTimeout(cursor.toArray(), SLOW_OPS_TIMEOUT_MS, '$currentOp');
    source.ok = true;

    const rows = [];
    for (const doc of docs) {
      const durationMs = Math.round(Number(doc.microsecs_running || 0) / 1000);
      if (durationMs < minMs) continue;
      if (!doc.op || doc.op === 'none') continue;
      const ns = String(doc.ns || '');
      if (INTERNAL_NS.test(ns)) continue;
      if (INTERNAL_DESC.test(String(doc.desc || ''))) continue;
      // The aggregation that is reading $currentOp is this request itself.
      if (doc.command && doc.command.aggregate === 1 && doc.command.pipeline?.[0]?.$currentOp) continue;

      const parsed = parseQuietly(doc);
      const parts = namespaceParts(ns);
      rows.push({
        opid: doc.opid ?? null,
        op: parsed ? parsed.operation : doc.op,
        database: parsed ? parsed.databaseName : parts.database,
        collection: parsed ? parsed.collectionName : parts.collection,
        ns: ns || null,
        durationMs,
        planSummary: doc.planSummary || '',
        collscan: /COLLSCAN/.test(doc.planSummary || ''),
        waitingForLock: Boolean(doc.waitingForLock),
        client: doc.client || doc.client_s || null,
        appName: doc.appName || null,
        effectiveUsers: Array.isArray(doc.effectiveUsers)
          ? doc.effectiveUsers.map((u) => u.user).filter(Boolean)
          : [],
        desc: doc.desc || null,
        commandSummary: commandSummaryOf(parsed, doc.op, ns),
        // The whole $currentOp entry, for the slow-query collector to analyse.
        // Not sent to the Monitor page, which has no use for it.
        ...(keepRaw ? { queryHash: parsed ? parsed.queryHash : '', sampleOp: doc } : {}),
      });
    }
    rows.sort((a, b) => b.durationMs - a.durationMs);
    return { source, rows: rows.slice(0, limit), total: rows.length };
  } catch (err) {
    source.error = err.message;
    return { source, rows: [], total: 0 };
  }
}

/**
 * Slow-query lines from the server's own log buffer.
 *
 * getLog returns each line as a JSON string; a build that is not logging in
 * the structured format returns lines this cannot parse, which is not an
 * error — there is simply nothing to report from it.
 */
async function readLoggedOps(client, minMs, limit) {
  const source = { ok: false, error: null, capped: false };
  try {
    const res = await withTimeout(
      client.db('admin').command({ getLog: 'global' }),
      SLOW_OPS_TIMEOUT_MS,
      'getLog'
    );
    source.ok = true;
    // `totalLinesWritten` past the size of the buffer means the oldest lines
    // are already gone: this is a window, not a history.
    source.capped = Number(res.totalLinesWritten || 0) > (res.log || []).length;

    const rows = [];
    for (const line of res.log || []) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.id !== SLOW_QUERY_LOG_ID) continue;
      const attr = entry.attr || {};
      const durationMs = Number(attr.durationMillis ?? attr.workingMillis ?? 0);
      if (!Number.isFinite(durationMs) || durationMs < minMs) continue;

      const parsed = parseQuietly(entry);
      const parts = namespaceParts(attr.ns);
      rows.push({
        ts: entry.t?.$date ? new Date(entry.t.$date).toISOString() : null,
        op: parsed ? parsed.operation : attr.type || attr.op || 'command',
        database: parsed ? parsed.databaseName : parts.database,
        collection: parsed ? parsed.collectionName : parts.collection,
        ns: attr.ns || null,
        durationMs,
        planSummary: attr.planSummary || '',
        collscan: /COLLSCAN/.test(attr.planSummary || ''),
        docsExamined: Number(attr.docsExamined || 0),
        keysExamined: Number(attr.keysExamined || 0),
        nReturned: Number(attr.nreturned ?? attr.nReturned ?? 0),
        // Same hash and same shape string as /dashboard/dba/slow-queries, so
        // one query shape is recognisable across both pages.
        queryHash: parsed ? parsed.queryHash : '',
        shape: parsed ? describeParsed(parsed) : `${attr.type || 'op'} ${attr.ns || ''}`.trim(),
        // Kept whole and unredacted: this is what POST /long-queries parses,
        // and a trimmed copy would record a query nobody can act on.
        sampleOp: entry,
      });
    }
    rows.sort((a, b) => b.durationMs - a.durationMs);
    return { source, rows: rows.slice(0, limit), total: rows.length };
  } catch (err) {
    source.error = err.message;
    return { source, rows: [], total: 0 };
  }
}

/**
 * One cluster's operations running right now past `minMs`, with their raw
 * $currentOp entries — the "running" half of Slow Operations, for the
 * collector. Never throws.
 */
function readClusterRunning(cluster, minMs) {
  return runWithCluster(cluster.key, async () => {
    const client = activeCluster()?.key === cluster.key ? activeDataConnection()?.getClient() : null;
    if (!client) return { source: { ok: false, error: 'Cluster is not connected' }, rows: [] };
    return readRunningOps(client, minMs, SLOW_OPS_MAX_LIMIT, { keepRaw: true });
  }).catch((err) => ({ source: { ok: false, error: err.message }, rows: [] }));
}

/**
 * One cluster's $queryStats: every query shape the server has run, with its
 * totals, kept by the server itself (MongoDB 8.0+). Unlike the log it does not
 * roll over in minutes, and unlike the profiler it needs nothing switched on.
 * Read-only. Never throws.
 */
function readClusterQueryStats(cluster) {
  return runWithCluster(cluster.key, async () => {
    const client = activeCluster()?.key === cluster.key ? activeDataConnection()?.getClient() : null;
    if (!client) return { source: { ok: false, error: 'Cluster is not connected' }, entries: [] };
    const entries = await withTimeout(
      client.db('admin').aggregate([{ $queryStats: {} }], { maxTimeMS: SLOW_OPS_TIMEOUT_MS }).toArray(),
      SLOW_OPS_TIMEOUT_MS,
      '$queryStats'
    );
    return { source: { ok: true, error: null }, entries };
  }).catch((err) => ({ source: { ok: false, error: err.message }, entries: [] }));
}

/** GET /monitor/slow-ops — what is slow on the cluster in session, now. */
async function getSlowOps({ minMs, limit } = {}) {
  const min = clampNumber(minMs, SLOW_OPS_DEFAULT_MIN_MS, SLOW_OPS_MIN_MS_FLOOR, SLOW_OPS_MIN_MS_CEILING, 'minMs');
  const cap = clampNumber(limit, SLOW_OPS_DEFAULT_LIMIT, 1, SLOW_OPS_MAX_LIMIT, 'limit');

  const client = activeDataConnection()?.getClient();
  if (!client) throw new ApiError(503, 'Database connection is not ready');

  // Neither read depends on the other, and one of them may be refused.
  const [running, recent] = await Promise.all([
    readRunningOps(client, min, cap),
    readLoggedOps(client, min, cap),
  ]);

  return {
    data: { running: running.rows, recent: recent.rows },
    meta: {
      minMs: min,
      limit: cap,
      collectedAt: new Date().toISOString(),
      runningCount: running.total,
      recentCount: recent.total,
      truncated: running.total > running.rows.length || recent.total > recent.rows.length,
    },
    sources: { currentOp: running.source, log: recent.source },
  };
}

module.exports = {
  getSlowQueries,
  readCollscanGroups,
  // The slow-query collector reads each cluster's log the same way.
  readClusterLog,
  groupLogRows,
  readCluster,
  readClusterRunning,
  readClusterQueryStats,
  getCollscanStats,
  getSlowLog,
  getProfilerStatus,
  setProfilerLevel,
  getSlowOps,
  groupEntries,
  DEFAULT_MIN_MS,
  PER_DB_DOC_CAP,
  inSlowHours,
};
