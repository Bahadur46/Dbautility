'use strict';

const { config } = require('../config/env');
const clusters = require('../config/clusters');
const { runWithCluster, activeCluster } = require('../config/clusterConnections');
const slowQueryService = require('./slowQueryService');
const longQueryService = require('./longQueryService');
const optimizationService = require('./optimizationService');
const OptimizationActivity = require('../models/OptimizationActivity');

/**
 * The slow-query collector: finds long queries on every cluster by itself.
 *
 * Every few minutes it reads each cluster's server log (getLog — the same read
 * the Monitor page makes, nothing is switched on), keeps the slow-query lines
 * over the threshold, drops the server's own chatter, and puts each new query
 * shape on the dashboard as a PENDING long query — exactly what "Track" in the
 * slow query panel does by hand.
 *
 * One row per query shape per cluster, for good. A shape already on the board
 * in ANY status is left alone: pending is already work, done is done, and an
 * IGNORED one was a person's decision that the collector must not undo every
 * five minutes. A row the collector added itself only has its "worst seen" and
 * "last seen" refreshed, so the board shows the query is still happening.
 *
 * The log is the source, not system.profile: the profiler is usually off and on
 * some tiers cannot be turned on, while slow queries are always logged.
 */

// Recorded as this user, so the board says who put the row there.
const BOT_USER = { userId: 'system:slow-query-collector', userName: 'Slow-query collector', isAdmin: true };
const SOURCE = 'auto';

// The server talking to itself, not an application's query.
const SYSTEM_DATABASES = new Set(['admin', 'local', 'config']);
const SYSTEM_APPS = /mongot|mms|monitoring|automation agent|backup agent/i;

/**
 * The operation inside a sample: a log line keeps it under `attr`, a
 * system.profile document is the operation itself.
 */
const opOf = (sample) => (sample && (sample.attr || sample)) || {};

// The command that opened a cursor: top-level in the log and the profiler,
// under `cursor` in a running getMore's $currentOp entry.
const originOf = (op) => op.originatingCommand || (op.cursor && op.cursor.originatingCommand) || null;

/** A system.profile document in the row shape the log reader produces. */
function profileRow(doc) {
  const [database, ...rest] = String(doc.ns || '').split('.');
  return {
    database,
    collection: rest.join('.'),
    ns: doc.ns,
    collscan: /COLLSCAN/.test(doc.planSummary || ''),
    sampleOp: doc,
  };
}

/** Why a log line is not an application's long query, or null when it is one. */
function noiseReason(row) {
  const attr = opOf(row.sampleOp);
  const ns = String(attr.ns || row.ns || '');
  const database = row.database || ns.split('.')[0];
  if (!database || SYSTEM_DATABASES.has(database)) return 'system-namespace';
  if (!row.collection || row.collection === '$cmd') return 'no-collection';
  if (SYSTEM_APPS.test(String(attr.appName || ''))) return 'system-app';
  const command = attr.command || {};
  // A getMore is the tail of a cursor; without the command that opened it
  // there is no query to diagnose, only the time it spent waiting.
  if (command.getMore !== undefined && !originOf(attr)) return 'orphan-getmore';
  // Change streams are slow by design — they wait for writes.
  if (JSON.stringify([command, originOf(attr) || null]).includes('"$changeStream"')) {
    return 'change-stream';
  }
  return null;
}

/**
 * The log row with the operation that can actually be diagnosed. A getMore's
 * own command is just the cursor id; the filter and sort are in the command
 * that opened the cursor, so that is what gets analysed and recorded.
 */
function diagnosable(row) {
  const attr = opOf(row.sampleOp);
  if (!attr.command || attr.command.getMore === undefined || !originOf(attr)) return row;
  const op = { ...attr, command: originOf(attr) };
  return { ...row, sampleOp: row.sampleOp.attr ? { ...row.sampleOp, attr: op } : op };
}

/**
 * The log's groups and the profiler's, one per query shape. The same run can
 * be in both, so counts are not added — the larger is kept — and the slowest
 * sample wins.
 */
function mergeGroups(lists) {
  const out = new Map();
  for (const g of lists.flat()) {
    const key = g.queryHash ? `h:${g.queryHash}` : `k:${shapeKey(g)}`;
    const seen = out.get(key);
    if (!seen) {
      out.set(key, { ...g, lastSeen: g.lastSeen ? new Date(g.lastSeen).getTime() : 0 });
      continue;
    }
    seen.count = Math.max(seen.count, g.count);
    seen.totalMs = Math.max(seen.totalMs, g.totalMs);
    seen.lastSeen = Math.max(seen.lastSeen, g.lastSeen ? new Date(g.lastSeen).getTime() : 0);
    if (g.maxMs > seen.maxMs) {
      seen.maxMs = g.maxMs;
      seen.sampleOp = g.sampleOp;
      seen.planSummary = g.planSummary;
    }
  }
  return [...out.values()];
}

/** The dedup key for a shape the server gave no hash for. */
const shapeKey = (g) => `${g.database}.${g.collection}|${g.shape}`;

/**
 * One hash per query shape, whatever the source: the same precedence
 * longQueryService.parseOp uses, which is what a recorded row stores. A profile
 * document's own `queryHash` is the plan cache's, and grouping on it would
 * never match the row it was recorded as.
 */
const withShapeHash = (doc) => ({
  ...doc,
  queryHash: doc.queryShapeHash || doc.planCacheShapeHash || doc.queryHash || '',
});

/**
 * "db.coll|a,b,c" — the index a query wants, on its collection. Two shapes
 * that want the same index are one piece of work. Null when nothing is
 * recommended: a scan with no filter to index is told apart by its shape alone.
 */
function indexKeyOf(database, collection, recommendedIndex) {
  const keys = recommendedIndex && recommendedIndex.keys;
  if (!collection || !keys || !Object.keys(keys).length) return null;
  return `${database || ''}.${collection}|${Object.keys(keys).join(',')}`;
}

/* ---------- $queryStats ---------- */

/** {$and:[{a:{$eq:x}},{b:{$gte:y}}]} → {a:{$eq:x}, b:{$gte:y}}: the form the index advice reads. */
function flattenAnd(filter) {
  if (!filter || typeof filter !== 'object' || !Array.isArray(filter.$and)) return filter || {};
  const out = {};
  for (const [k, v] of Object.entries(filter)) if (k !== '$and') out[k] = v;
  for (const part of filter.$and) {
    const flat = flattenAnd(part);
    for (const [field, cond] of Object.entries(flat)) {
      const both = out[field] && typeof out[field] === 'object' && cond && typeof cond === 'object';
      out[field] = both ? { ...out[field], ...cond } : cond;
    }
  }
  return out;
}

/** The leading $match stages as one — the server merges them, and only they can use an index. */
function mergeLeadingMatch(pipeline) {
  const stages = Array.isArray(pipeline) ? pipeline : [];
  let i = 0;
  let match = {};
  while (i < stages.length && stages[i] && stages[i].$match) {
    const flat = flattenAnd(stages[i].$match);
    for (const [field, cond] of Object.entries(flat)) {
      const both = match[field] && typeof match[field] === 'object' && cond && typeof cond === 'object';
      match[field] = both ? { ...match[field], ...cond } : cond;
    }
    i += 1;
  }
  return i ? [{ $match: match }, ...stages.slice(i)] : stages;
}

const statOf = (m, name) => (m && m[name] && typeof m[name] === 'object' ? m[name] : { sum: 0, max: 0 });

/**
 * One $queryStats entry as a profile-shaped document: the shape's command
 * (values are "?number" placeholders — the fields are what the index advice
 * needs), its worst single run, and a COLLSCAN plan when it examined documents
 * without ever touching an index key.
 */
function queryStatsDoc(entry) {
  const shape = (entry.key && entry.key.queryShape) || {};
  const ns = shape.cmdNs || {};
  const coll = ns.coll || '';
  const cmd = shape.command || 'command';
  const metrics = entry.metrics || {};
  const exec = metrics.queryExec || {};
  const docs = statOf(exec, 'docsExamined');
  const keys = statOf(exec, 'keysExamined');

  let command;
  if (cmd === 'find') command = { find: coll, filter: flattenAnd(shape.filter), sort: shape.sort };
  else if (cmd === 'aggregate') command = { aggregate: coll, pipeline: mergeLeadingMatch(shape.pipeline) };
  else if (cmd === 'distinct' || cmd === 'count') command = { [cmd]: coll, query: flattenAnd(shape.query) };
  else command = { [cmd]: coll, q: flattenAnd(shape.q || shape.query || shape.filter) };

  const app = entry.key && entry.key.client && entry.key.client.application;
  // The shape exactly as the server reports it, for showing: every stage and
  // option, not the flattened filter the index advice reads.
  const { cmdNs, command: _name, ...rest } = shape;
  const shapeCommand = { [cmd]: coll, ...rest, $db: ns.db || '' };
  return withShapeHash({
    shapeCommand,
    ns: `${ns.db || ''}.${coll}`,
    op: cmd,
    appName: (app && app.name) || '',
    command,
    planSummary: Number(keys.sum) === 0 && Number(docs.sum) > 0 ? 'COLLSCAN' : '',
    millis: Math.round(Number(statOf(metrics, 'totalExecMicros').max || 0) / 1000),
    docsExamined: Number(docs.max || 0),
    keysExamined: Number(keys.max || 0),
    nreturned: Number(statOf(exec, 'docsReturned').max || 0),
    ts: metrics.latestSeenTimestamp ? new Date(metrics.latestSeenTimestamp) : null,
    execCount: Number(metrics.execCount || 0),
    queryShapeHash: entry.queryShapeHash || '',
    source: 'queryStats',
  });
}

/* ---------- one run ---------- */

const state = {
  running: null,
  lastRunAt: null,
  lastFinishedAt: null,
  lastTrigger: null,
  lastResult: null,
  lastError: null,
};

/** Collect one cluster: read, filter, group, dedup, record. Never throws. */
async function collectCluster(cluster, { minMs, minDocs, maxPerRun, collscanOnly, windowHours }, { dryRun = false } = {}) {
  const out = {
    cluster: { key: cluster.key, label: cluster.label },
    ok: false,
    error: null,
    logLines: 0,
    profileEntries: 0,
    profiledDatabases: 0,
    runningOps: 0,
    queryStatsShapes: 0,
    queryStatsError: null,
    noise: 0,
    notCollscan: 0,
    shapes: 0,
    added: 0,
    refreshed: 0,
    alreadyOnBoard: 0,
    failed: 0,
    addedRows: [],
  };
  try {
    // The last day. The log buffer holds only its most recent lines, so the
    // profiler — on the databases where it is switched on — covers the rest.
    const start = new Date(Date.now() - windowHours * 60 * 60 * 1000);
    const read = await slowQueryService.readClusterLog(cluster, { start, end: null, minMs });
    if (!read.source || !read.source.ok) {
      // readClusterLog is also the check that the cluster is connected: without
      // it the profiler read would fall back to another server.
      out.error = (read.source && read.source.error) || 'The server log could not be read';
      return out;
    }
    const profiled = await slowQueryService
      .readCluster(cluster, { start, end: null, minMs, database: null })
      .catch(() => []);
    out.profiledDatabases = profiled.filter((p) => p.source && p.source.ok && p.source.profilingLevel).length;

    // Both sources through the same filters, as rows.
    const keep = (rows) => {
      const clean = rows.filter((r) => !noiseReason(r));
      out.noise += rows.length - clean.length;
      const kept = (collscanOnly ? clean.filter((r) => r.collscan) : clean).map(diagnosable);
      out.notCollscan += clean.length - kept.length;
      return kept;
    };
    out.logLines = read.rows.length;
    const logRows = keep(read.rows);
    const profileDocs = profiled.flatMap((p) => p.docs || []);
    out.profileEntries = profileDocs.length;

    // Running right now — the other half of Slow Operations. A query that has
    // not finished is not in the log or the profile yet, and one that never
    // finishes (killed, timed out) never will be. Read as profile-shaped
    // documents so one grouping serves both.
    const running = await slowQueryService.readClusterRunning(cluster, minMs);
    // Office hours (Colston, Kamdhenu): a query running outside them is not counted.
    const runningDocs = slowQueryService.inSlowHours(cluster, Date.now())
      ? (running.rows || []).map((r) => withShapeHash({ ...r.sampleOp, millis: r.durationMs, ts: new Date() }))
      : [];
    out.runningOps = runningDocs.length;

    // $queryStats: every shape the server has run, kept by the server itself,
    // so a COLLSCAN from hours ago is still here when the log has rolled over
    // and the profiler is off. A scan qualifies by time OR by documents read —
    // a fast scan of thousands of documents is still a missing index.
    const stats = await slowQueryService.readClusterQueryStats(cluster);
    out.queryStatsError = stats.source.ok ? null : stats.source.error;
    const statDocs = stats.entries
      .map(queryStatsDoc)
      .filter((d) => (!d.ts || d.ts >= start) && (d.millis >= minMs || (d.planSummary === 'COLLSCAN' && d.docsExamined >= minDocs)))
      // Office hours: judged by when the shape last ran; with no time it cannot be placed, so it is left out.
      .filter((d) => !cluster.slowHours || (d.ts && slowQueryService.inSlowHours(cluster, d.ts)));
    out.queryStatsShapes = statDocs.length;

    const docsKept = keep(
      [...profileDocs.map(withShapeHash), ...runningDocs, ...statDocs].map(profileRow)
    ).map((r) => r.sampleOp);

    const groups = mergeGroups([
      slowQueryService.groupLogRows([{ cluster, rows: logRows }]),
      slowQueryService.groupEntries([{ cluster, docs: docsKept }]),
    ]).sort((a, b) => b.maxMs - a.maxMs);
    out.shapes = groups.length;
    if (!groups.length) {
      out.ok = true;
      return out;
    }

    // Diagnose every shape first: the index each one wants is part of how a
    // duplicate is recognised. Pure — nothing is read or written.
    for (const g of groups) {
      try {
        g.analysis = longQueryService.analyze(g.sampleOp);
        g.parsed = longQueryService.parseOp(g.sampleOp);
        g.indexKey = indexKeyOf(g.analysis.databaseName, g.analysis.collectionName, g.analysis.recommendedIndex);
      } catch {
        g.analysis = null;
      }
    }

    // Everything already on the board for these shapes, in one read. IGNORED
    // counts: that was a decision, not an absence. Rows on the same collections
    // are read too, so a query that wants an index already asked for — by
    // another near-identical shape, or by a row a person added — is one task.
    const hashes = groups.map((g) => g.queryHash).filter(Boolean);
    const keys = groups.filter((g) => !g.queryHash).map(shapeKey);
    const collections = [...new Set(groups.map((g) => g.analysis && g.analysis.collectionName).filter(Boolean))];
    const existing = await OptimizationActivity.find({
      activityType: 'LONG_QUERY',
      cluster: cluster.key,
      $or: [
        { 'subjectDetail.queryHash': { $in: hashes } },
        { 'subjectDetail.autoKey': { $in: keys } },
        { collectionName: { $in: collections } },
      ],
    })
      .select({ _id: 1, status: 1, subjectDetail: 1, databaseName: 1, collectionName: 1 })
      .lean();
    const onBoard = new Map();
    for (const doc of existing) {
      const d = doc.subjectDetail || {};
      if (d.queryHash) onBoard.set(`h:${d.queryHash}`, doc);
      if (d.autoKey) onBoard.set(`k:${d.autoKey}`, doc);
      const idx = indexKeyOf(doc.databaseName, doc.collectionName, d.recommendedIndex);
      if (idx) onBoard.set(`i:${idx}`, doc);
    }
    const lookup = (g) =>
      onBoard.get(g.queryHash ? `h:${g.queryHash}` : `k:${shapeKey(g)}`) ||
      (g.indexKey ? onBoard.get(`i:${g.indexKey}`) : null);
    const remember = (g, doc) => {
      onBoard.set(g.queryHash ? `h:${g.queryHash}` : `k:${shapeKey(g)}`, doc);
      if (g.indexKey) onBoard.set(`i:${g.indexKey}`, doc);
    };

    for (const g of groups) {
      const known = lookup(g);
      if (known) {
        out.alreadyOnBoard += 1;
        // Only the collector's own rows, and only the "still happening" facts:
        // a row a person recorded is theirs, and its baseline is never moved.
        if (known.subjectDetail && known.subjectDetail.source === SOURCE && !dryRun) {
          const update = {
            $max: {
              'subjectDetail.autoSeen.maxMs': g.maxMs,
              'subjectDetail.autoSeen.lastSeen': g.lastSeen ? new Date(g.lastSeen) : new Date(),
            },
          };
          // Rows added before the full command was kept get it now — only from
          // the very shape they were recorded for, not a look-alike.
          const sameShape = g.queryHash && known.subjectDetail.queryHash === g.queryHash;
          if (!known.subjectDetail.command && sameShape) {
            update.$set = {
              'subjectDetail.command': g.sampleOp.shapeCommand || longQueryService.fullCommand(g.sampleOp),
              'subjectDetail.commandRedacted': g.sampleOp.source === 'queryStats',
            };
          }
          await OptimizationActivity.updateOne({ _id: known._id }, update).catch(() => {});
          out.refreshed += 1;
        }
        continue;
      }
      if (out.added >= maxPerRun) continue;

      const op = g.sampleOp;
      const { analysis, parsed } = g;
      if (!analysis) {
        // One shape the parser cannot place must not stop the rest.
        out.failed += 1;
        continue;
      }
      const docsRead = analysis.before ? analysis.before.documentsExamined : null;
      if (dryRun) {
        out.added += 1;
        out.addedRows.push({
          subject: analysis.subject,
          maxMs: g.maxMs,
          docsExamined: docsRead,
          via: op.source || (op.attr ? 'log' : op.microsecs_running !== undefined ? 'running' : 'profiler'),
          recommendedIndex: analysis.recommendedIndex ? analysis.recommendedIndex.keys : null,
        });
        remember(g, {});
        continue;
      }
      // record() stamps the cluster from the ambient context, so the write runs
      // inside this cluster's — not whichever one the server happens to be in.
      const activity = await runWithCluster(cluster.key, async () => {
        // runWithCluster falls back to the default context for a cluster that
        // has dropped since the read; the row would land under no cluster.
        if (activeCluster()?.key !== cluster.key) throw new Error('Cluster is not connected');
        const doc = await optimizationService.record({
          activityType: 'LONG_QUERY',
          databaseName: analysis.databaseName || g.database,
          collectionName: analysis.collectionName || g.collection,
          subject: analysis.subject || g.shape,
          subjectDetail: {
            queryHash: analysis.queryHash || g.queryHash || '',
            autoKey: g.queryHash ? '' : shapeKey(g),
            match: parsed.match,
            sort: parsed.sort,
            plan: analysis.plan,
            recommendedIndex: analysis.recommendedIndex,
            findings: analysis.findings,
            source: SOURCE,
            // The whole query, for the View popup. From $queryStats it is the
            // query's shape: literal values are "?number" / "?string".
            command: op.shapeCommand || longQueryService.fullCommand(op),
            commandRedacted: op.source === 'queryStats',
            autoSeen: {
              count: g.count,
              maxMs: g.maxMs,
              avgMs: g.count ? Math.round(g.totalMs / g.count) : null,
              firstDetectedAt: new Date(),
              lastSeen: g.lastSeen ? new Date(g.lastSeen) : new Date(),
            },
          },
          before: analysis.before,
          status: 'PENDING',
          notes:
            `Auto-added on ${cluster.label}: ${g.planSummary && /COLLSCAN/.test(g.planSummary) ? 'COLLSCAN, ' : ''}` +
            `slowest run ${g.maxMs} ms${docsRead !== null && docsRead !== undefined ? `, ${docsRead} documents examined` : ''}.`,
          user: BOT_USER,
        });
        if (doc) await optimizationService.autoLinkLongQuery(doc);
        return doc;
      });

      if (activity) {
        out.added += 1;
        out.addedRows.push({ _id: String(activity._id), subject: activity.subject, maxMs: g.maxMs });
        // Two shapes in one run can share a hash once parsed; keep the second off.
        remember(g, activity);
      } else {
        out.failed += 1;
      }
    }
    out.ok = true;
  } catch (err) {
    out.error = err.message;
  }
  return out;
}

/** One pass over every configured cluster, or just `clusterKey`. */
async function run({ trigger = 'schedule', clusterKey = '', dryRun = false } = {}) {
  const settings = config.slowQueryCollector;
  const tracked = (c) => settings.clusters.includes('all') || settings.clusters.includes(c.key);
  const inScope = clusters.clusters.filter((c) => (clusterKey ? c.key === clusterKey : tracked(c)));
  const startedAt = new Date();
  if (!dryRun) {
    state.lastRunAt = startedAt.toISOString();
    state.lastTrigger = trigger;
  }

  // Clusters are independent servers: read them side by side, and one that is
  // down only fails its own line.
  const perCluster = await Promise.all(inScope.map((c) => collectCluster(c, settings, { dryRun })));
  // A dry run reports what it would add and leaves the status alone.
  if (dryRun) return { dryRun: true, clusters: perCluster };
  const totals = perCluster.reduce(
    (t, c) => ({
      added: t.added + c.added,
      refreshed: t.refreshed + c.refreshed,
      alreadyOnBoard: t.alreadyOnBoard + c.alreadyOnBoard,
      noise: t.noise + c.noise,
      failedClusters: t.failedClusters + (c.ok ? 0 : 1),
    }),
    { added: 0, refreshed: 0, alreadyOnBoard: 0, noise: 0, failedClusters: 0 }
  );

  const result = {
    trigger,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    totals,
    clusters: perCluster,
  };
  state.lastResult = result;
  state.lastFinishedAt = result.finishedAt;
  state.lastError = null;

  if (totals.added || totals.failedClusters) {
    // eslint-disable-next-line no-console
    console.log(
      `[slow-query-collector] ${totals.added} long quer${totals.added === 1 ? 'y' : 'ies'} added` +
        perCluster.map((c) => ` · ${c.cluster.key}: ${c.ok ? `+${c.added}` : `failed (${c.error})`}`).join('')
    );
  }
  return result;
}

/** Run unless a run is already going; a second caller shares the first run. */
function runOnce(opts) {
  if (!state.running) {
    state.running = run(opts)
      .catch((err) => {
        state.lastError = err.message;
        // eslint-disable-next-line no-console
        console.error('[slow-query-collector] Run failed:', err.message);
        return null;
      })
      .finally(() => {
        state.running = null;
      });
  }
  return state.running;
}

/* ---------- the schedule ---------- */

let timer = null;
let firstRun = null;

/** Start the interval. Called once at server start. */
function start() {
  if (timer) return;
  const settings = config.slowQueryCollector;
  if (!settings.enabled) {
    // eslint-disable-next-line no-console
    console.log('[slow-query-collector] Off — AUTO_TRACK_ENABLED=false');
    return;
  }
  const everyMs = settings.intervalMinutes * 60 * 1000;
  timer = setInterval(() => {
    runOnce({ trigger: 'schedule' });
  }, everyMs);
  timer.unref();
  // A first pass shortly after boot, once the cluster connections have had a
  // moment to come up, rather than a full interval of an empty board.
  firstRun = setTimeout(() => runOnce({ trigger: 'startup' }), 60 * 1000);
  firstRun.unref();
  // eslint-disable-next-line no-console
  console.log(
    `[slow-query-collector] Every ${settings.intervalMinutes} min, ${settings.collscanOnly ? 'COLLSCAN ' : ''}queries of ${settings.minMs} ms or more in the last ${settings.windowHours} h on ${settings.clusters.join(', ')}, at most ${settings.maxPerRun} new per cluster per run`
  );
}

function stop() {
  if (timer) clearInterval(timer);
  if (firstRun) clearTimeout(firstRun);
  timer = null;
  firstRun = null;
}

/** What the dashboard's status line shows. */
function status() {
  const settings = config.slowQueryCollector;
  const everyMs = settings.intervalMinutes * 60 * 1000;
  const last = state.lastResult;
  return {
    enabled: settings.enabled,
    scheduled: Boolean(timer),
    intervalMinutes: settings.intervalMinutes,
    minMs: settings.minMs,
    collscanOnly: settings.collscanOnly,
    minDocs: settings.minDocs,
    maxPerRun: settings.maxPerRun,
    clusters: settings.clusters,
    windowHours: settings.windowHours,
    source: 'log+profiler+running+queryStats',
    running: Boolean(state.running),
    lastRunAt: state.lastRunAt,
    lastFinishedAt: state.lastFinishedAt,
    lastTrigger: state.lastTrigger,
    nextRunAt: timer && state.lastRunAt ? new Date(Date.parse(state.lastRunAt) + everyMs).toISOString() : null,
    lastError: state.lastError,
    last: last
      ? {
          ...last,
          // The status line needs counts, not every row the run wrote.
          clusters: last.clusters.map(({ addedRows, ...c }) => c),
        }
      : null,
  };
}

/** What a run would add now, writing nothing. */
const preview = ({ clusterKey = '' } = {}) => run({ trigger: 'preview', clusterKey, dryRun: true });

module.exports = { start, stop, runNow: runOnce, preview, status, noiseReason, queryStatsDoc, BOT_USER, SOURCE };
