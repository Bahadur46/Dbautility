'use strict';

const { config } = require('../config/env');
const clusters = require('../config/clusters');
const { runWithCluster, activeCluster, activeDataConnection } = require('../config/clusterConnections');
const IndexDecision = require('../models/IndexDecision');
const AutoDropRun = require('../models/AutoDropRun');
const IndexCreateApproval = require('../models/IndexCreateApproval');
const indexService = require('./indexService');
const indexHealthService = require('./indexHealthService');
const queryExecutorService = require('./queryExecutorService');
const ApiError = require('../utils/ApiError');

/**
 * The nightly bot that drops the indexes approved on the Index Health page.
 *
 * Approval is a judgement made days earlier, on a scan older still, so the bot
 * trusts none of it. Right before each drop it re-reads the index from the
 * server and drops only if every one of these still holds — otherwise it
 * skips, leaves the approval in place, and says why in the run report:
 *
 *   - the index still exists, with the keys that were approved;
 *   - it is not _id_, unique or TTL (dropping those changes behaviour);
 *   - approved as UNUSED: its usage counter is still 0;
 *   - approved as REDUNDANT: another index on the collection still covers it.
 *
 * The drop itself goes through the same path as the Drop Index page, so it is
 * audited (DROP, with the approver named in the reason), a Manual Index behind
 * it is set INACTIVE, and the dashboard counts it.
 *
 * Runs once per night across every server instance: see AutoDropRun.runKey.
 */

const BOT_USER = { userId: 'system:auto-drop', userName: 'Auto-drop bot', isAdmin: true };
const TICK_MS = 60 * 1000;
const PER_CALL_TIMEOUT_MS = 15000;
// Most rows of the waiting list the status call returns; approvedCount has the total.
const WAITING_LIMIT = 500;

const keysOf = (spec) => Object.entries(spec || {}).map(([field, direction]) => ({ field, direction }));
const sameJson = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/* ---------- the clock ---------- */

/** Wall-clock date and HH:MM in the configured timezone. */
function wallClock(date = new Date(), timeZone = config.autoDrop.timezone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * What is wrong with the configured schedule, or '' if nothing. A time that is
 * not HH:MM never equals the clock, and an unknown timezone makes every tick
 * throw — both would leave the bot "on" and silently never running.
 */
function scheduleProblem() {
  const { time, timezone } = config.autoDrop;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return `AUTO_DROP_TIME "${time}" is not HH:MM (24-hour)`;
  try {
    wallClock(new Date(), timezone);
  } catch {
    return `AUTO_DROP_TIMEZONE "${timezone}" is not a known timezone`;
  }
  return '';
}

/** The next moment the schedule fires, found by stepping minute by minute (≤ 1 day). */
function nextRunAt(from = new Date()) {
  const start = new Date(Math.floor(from.getTime() / TICK_MS) * TICK_MS + TICK_MS);
  for (let i = 0; i <= 24 * 60; i += 1) {
    const t = new Date(start.getTime() + i * TICK_MS);
    if (wallClock(t).time === config.autoDrop.time) return t;
  }
  return null;
}

/* ---------- checking one approval against the live server ---------- */

/**
 * Re-read one approved index on its cluster and decide whether it may go.
 * Returns { ok: true, index } or { ok: false, reason }. Never throws.
 */
async function recheck(decision) {
  try {
    const client = activeDataConnection().getClient();
    const col = client.db(decision.database).collection(decision.collectionName);
    const usage = await withTimeout(
      col.aggregate([{ $indexStats: {} }], { maxTimeMS: PER_CALL_TIMEOUT_MS }).toArray(),
      PER_CALL_TIMEOUT_MS,
      '$indexStats'
    );
    const indexes = usage.every((u) => u.spec) ? usage.map((u) => u.spec) : await col.listIndexes().toArray();
    const index = indexes.find((i) => i.name === decision.indexName);

    if (!index) return { ok: false, gone: true, reason: 'The index no longer exists — nothing to drop' };
    if (!sameJson(keysOf(index.key), decision.keys)) {
      return { ok: false, reason: 'The index was recreated with different keys since it was approved' };
    }
    if (index.name === '_id_') return { ok: false, reason: '_id_ is never dropped' };
    if (index.unique || (index.expireAfterSeconds !== undefined && index.expireAfterSeconds !== null)) {
      return { ok: false, reason: 'Unique and TTL indexes change behaviour when dropped — never dropped automatically' };
    }

    const opsByName = new Map(usage.map((u) => [u.name, Number(u.accesses && u.accesses.ops) || 0]));
    if (decision.kind === 'unused') {
      const ops = opsByName.get(index.name);
      if (ops === undefined) return { ok: false, reason: 'Its usage counter could not be read' };
      if (ops > 0) {
        return { ok: false, reason: `It has been used ${ops} time${ops === 1 ? '' : 's'} since the counters last reset — no longer unused` };
      }
    } else {
      const covered = indexHealthService.findRedundant(indexes, opsByName).find((r) => r.index.name === index.name);
      if (!covered) return { ok: false, reason: 'No other index covers it any more — no longer redundant' };
    }
    return { ok: true, index };
  } catch (err) {
    return { ok: false, reason: `Could not re-check the index: ${err.message}` };
  }
}

/* ---------- a run ---------- */

let running = null;

/**
 * Re-read one create approval on its cluster and decide whether to build it.
 * Returns { ok: true } or { ok: false, done?, reason }; `done` means there is
 * nothing left to build, so the approval can go. Never throws.
 */
async function recheckCreate(approval) {
  try {
    const db = activeDataConnection().getClient().db(approval.database);
    const exists = await db.listCollections({ name: approval.collectionName }, { nameOnly: true }).toArray();
    // createIndex on a missing collection would quietly create the collection.
    if (!exists.length) return { ok: false, done: true, reason: 'The collection no longer exists' };

    const indexes = await withTimeout(
      db.collection(approval.collectionName).listIndexes().toArray(),
      PER_CALL_TIMEOUT_MS,
      'listIndexes'
    );
    const sameKeys = indexes.find((i) => sameJson(i.key, approval.keys));
    if (sameKeys) return { ok: false, done: true, reason: `Already built as "${sameKeys.name}"` };
    if (indexes.some((i) => i.name === approval.indexName)) {
      return { ok: false, reason: `Another index is already named "${approval.indexName}" with different keys` };
    }

    const ManualIndex = require('../models/ManualIndex');
    const { equalsInsensitive } = require('../utils/query');
    const taken = await ManualIndex.findOne({ indexName: equalsInsensitive(approval.indexName) }).lean();
    if (taken) {
      return {
        ok: false,
        reason: `A Manual Index named "${approval.indexName}" already exists (${taken.databaseName || '?'}.${taken.collectionName}) — undo and approve under another name`,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `Could not re-check the collection: ${err.message}` };
  }
}

/** The POST /api/manual-indexes payload for one create approval. */
function createPayload(a) {
  const keys = Object.entries(a.keys || {}).map(([field, direction]) => ({ field, direction: String(direction) }));
  return {
    indexName: a.indexName,
    description: `Built by the nightly bot — approved by ${a.approvedBy?.userName || 'unknown'}${a.source ? ` (${a.source})` : ''}`.slice(0, 500),
    databaseName: a.database,
    collectionName: a.collectionName,
    keys,
    indexType: keys.length > 1 ? 'COMPOUND' : 'SINGLE',
    status: 'ACTIVE',
    options: { unique: false, sparse: false },
    longQueryId: a.longQueryId ? String(a.longQueryId) : undefined,
  };
}

/** Build (or, with dryRun, list) every approved create, cluster by cluster. */
async function runCreates({ dryRun, results, counts }) {
  const approved = await IndexCreateApproval.find({}).sort({ approvedAt: 1 }).lean();
  counts.createApproved = approved.length;
  let budget = config.autoCreate.maxPerRun;
  const { createAndApply } = require('../controllers/manualIndexController');

  for (const cluster of clusters.clusters) {
    const mine = approved.filter((a) => a.cluster === cluster.key);
    if (!mine.length) continue;

    await runWithCluster(cluster.key, async () => {
      const connected = activeCluster()?.key === cluster.key;
      for (const a of mine) {
        const row = {
          action: 'create',
          cluster: cluster.key,
          database: a.database,
          collectionName: a.collectionName,
          indexName: a.indexName,
          kind: 'long-query',
          approvedBy: a.approvedBy?.userName || '',
          approvedAt: a.approvedAt || null,
        };
        const skip = (reason) => {
          counts.skipped += 1;
          results.push({ ...row, outcome: 'skipped', reason });
        };
        if (!connected) { skip(`${cluster.label} is not connected`); continue; }
        if (budget <= 0) { skip(`Nightly limit of ${config.autoCreate.maxPerRun} builds reached — left for the next run`); continue; }

        const check = await recheckCreate(a);
        if (check.done && !dryRun) {
          await IndexCreateApproval.deleteOne({ _id: a._id }).catch(() => {});
          skip(`${check.reason} — approval cleared`);
          continue;
        }
        if (!check.ok) { skip(check.reason); continue; }

        if (dryRun) {
          results.push({ ...row, outcome: 'would-create', reason: 'Passes every check' });
          budget -= 1;
          continue;
        }

        try {
          await createAndApply({ body: createPayload(a), user: BOT_USER, req: null });
          await IndexCreateApproval.deleteOne({ _id: a._id });
          counts.created += 1;
          budget -= 1;
          results.push({ ...row, outcome: 'created', reason: '' });
        } catch (err) {
          counts.failed += 1;
          const detail = Array.isArray(err.errors) ? `: ${err.errors.map((e) => e.message).join('; ')}` : '';
          results.push({ ...row, outcome: 'failed', reason: `${err.message}${detail}` });
        }
      }
    });
  }
}

/**
 * Drop (or, with dryRun, list) every approved index that still passes its
 * re-check, cluster by cluster, then build the approved creates. Each half
 * runs only while its switch is on — a dry run previews both. Returns the
 * stored run report.
 */
async function run({ trigger, dryRun = false, startedBy = BOT_USER.userName, runKey }) {
  const doDrops = dryRun || config.autoDrop.enabled;
  const doCreates = dryRun || config.autoCreate.enabled;
  const report = await AutoDropRun.create({
    runKey,
    trigger,
    dryRun,
    startedBy,
    startedAt: new Date(),
  });

  const results = [];
  const counts = { approved: 0, dropped: 0, createApproved: 0, created: 0, skipped: 0, failed: 0 };
  try {
    const approved = doDrops ? await IndexDecision.find({ decision: 'APPROVED' }).sort({ decidedAt: 1 }).lean() : [];
    counts.approved = approved.length;
    let budget = config.autoDrop.maxPerRun;

    for (const cluster of clusters.clusters) {
      const mine = approved.filter((d) => d.cluster === cluster.key);
      if (!mine.length) continue;
      const droppedHere = [];

      await runWithCluster(cluster.key, async () => {
        // runWithCluster falls back to the default connection for a cluster
        // that is not connected — never drop on the wrong server.
        const connected = activeCluster()?.key === cluster.key;
        for (const d of mine) {
          const row = {
            action: 'drop',
            cluster: cluster.key,
            database: d.database,
            collectionName: d.collectionName,
            indexName: d.indexName,
            kind: d.kind,
            approvedBy: d.decidedBy?.userName || '',
            approvedAt: d.decidedAt || null,
            sizeBytes: d.sizeBytes ?? null,
          };
          const skip = (reason) => {
            counts.skipped += 1;
            results.push({ ...row, outcome: 'skipped', reason });
          };
          if (!connected) { skip(`${cluster.label} is not connected`); continue; }
          if (budget <= 0) { skip(`Nightly limit of ${config.autoDrop.maxPerRun} drops reached — left for the next run`); continue; }

          const check = await recheck(d);
          if (check.gone && !dryRun) {
            // Dropped some other way since it was approved: the approval has
            // nothing left to act on, so it leaves the waiting list.
            await IndexDecision.deleteOne({ _id: d._id }).catch(() => {});
            skip(`${check.reason} — approval cleared`);
            continue;
          }
          if (!check.ok) { skip(check.reason); continue; }

          if (dryRun) {
            results.push({ ...row, outcome: 'would-drop', reason: 'Passes every check' });
            budget -= 1;
            continue;
          }

          try {
            const approvedOn = d.decidedAt ? new Date(d.decidedAt).toISOString().slice(0, 10) : 'unknown date';
            await queryExecutorService.execute({
              command: indexService.dropIndexCommand({
                databaseName: d.database,
                collectionName: d.collectionName,
                indexName: d.indexName,
              }),
              reason: `Auto-drop bot: ${d.kind} index approved by ${d.decidedBy?.userName || 'unknown'} on ${approvedOn}`,
              user: BOT_USER,
              req: null,
            });
            // The approval is fulfilled; the audit trail and this report keep the history.
            await IndexDecision.deleteOne({ _id: d._id });
            droppedHere.push({ database: d.database, collection: d.collectionName, indexName: d.indexName });
            counts.dropped += 1;
            budget -= 1;
            results.push({ ...row, outcome: 'dropped', reason: '' });
          } catch (err) {
            counts.failed += 1;
            results.push({ ...row, outcome: 'failed', reason: err.message });
          }
        }
      });

      if (droppedHere.length) await indexHealthService.forgetIndexes(cluster.key, droppedHere);
    }

    // After the drops: a build is the heavier job, and it should never compete
    // with one on the same night's budget.
    if (doCreates) await runCreates({ dryRun, results, counts });

    if (counts.dropped || counts.created) require('./insightsService')._cache.clear();
    await AutoDropRun.updateOne(
      { _id: report._id },
      { $set: { status: 'finished', finishedAt: new Date(), counts, results } }
    );
  } catch (err) {
    await AutoDropRun.updateOne(
      { _id: report._id },
      { $set: { status: 'failed', finishedAt: new Date(), error: err.message, counts, results } }
    ).catch(() => {});
  }
  // eslint-disable-next-line no-console
  console.log(
    `[auto-drop] ${dryRun ? 'Dry run' : 'Run'} ${runKey}: ${counts.dropped} dropped of ${counts.approved}, ${counts.created} created of ${counts.createApproved}, ${counts.skipped} skipped, ${counts.failed} failed`
  );
  return AutoDropRun.findById(report._id).lean();
}

/* ---------- the schedule ---------- */

let timer = null;
let lastDay = null;

/** Either half of the bot switched on — the schedule runs while one is. */
const botEnabled = () => config.autoDrop.enabled || config.autoCreate.enabled;

async function tick() {
  if (!botEnabled() || running) return;
  const now = wallClock();
  if (now.time !== config.autoDrop.time || lastDay === now.day) return;
  // One run per night for the whole deployment: the first instance to insert
  // tonight's key runs; every other one gets a duplicate key and stands down.
  const runKey = `schedule:${now.day}`;
  let taken;
  try {
    taken = await AutoDropRun.exists({ runKey });
  } catch {
    // The central database is not answering: try again next minute rather
    // than mark tonight done. (Only while the clock still reads the run time.)
    return;
  }
  lastDay = now.day;
  if (taken) return;
  running = run({ trigger: 'schedule', runKey })
    .catch((err) => {
      if (err && err.code !== 11000) {
        // eslint-disable-next-line no-console
        console.error('[auto-drop] Run failed:', err.message);
      }
    })
    .finally(() => {
      running = null;
    });
}

/** Start the minute ticker. Called once at server start. */
function start() {
  if (timer) return;
  if (!botEnabled()) {
    // No ticker at all while it is off — nothing that could fire at 01:00.
    // eslint-disable-next-line no-console
    console.log('[auto-drop] Off — set AUTO_DROP_ENABLED=true and/or AUTO_CREATE_ENABLED=true to schedule it');
    return;
  }
  const problem = scheduleProblem();
  if (problem) {
    // eslint-disable-next-line no-console
    console.error(`[auto-drop] NOT scheduled: ${problem}`);
    return;
  }
  timer = setInterval(() => {
    tick().catch(() => {});
  }, TICK_MS);
  timer.unref();
  // eslint-disable-next-line no-console
  console.log(
    `[auto-drop] Scheduled daily at ${config.autoDrop.time} ${config.autoDrop.timezone} — drops ${config.autoDrop.enabled ? `on (max ${config.autoDrop.maxPerRun})` : 'off'}, creates ${config.autoCreate.enabled ? `on (max ${config.autoCreate.maxPerRun})` : 'off'}`
  );
}

/* ---------- what the page asks ---------- */

/** One create approval as the page shows it. */
function createRow(a) {
  return {
    _id: a._id,
    cluster: a.cluster,
    clusterLabel: a.clusterLabel || clusters.getCluster(a.cluster)?.label || a.cluster,
    database: a.database,
    collectionName: a.collectionName,
    indexName: a.indexName,
    keys: a.keys,
    longQueryId: a.longQueryId || null,
    source: a.source || '',
    reason: a.reason || '',
    approvedBy: a.approvedBy?.userName || '',
    approvedAt: a.approvedAt || null,
  };
}

/**
 * `cluster` narrows the waiting list and its count to one cluster (the one the
 * Index Health page is showing); empty means every cluster. The schedule and
 * the run reports are deployment-wide either way — one bot does every cluster.
 */
async function status({ cluster = '' } = {}) {
  const lastRuns = await AutoDropRun.find({}).sort({ startedAt: -1 }).limit(5).lean();
  const approved = { decision: 'APPROVED', ...(cluster ? { cluster: String(cluster) } : {}) };
  // What the next run will pick up, oldest approval first — the order it drops in.
  const waiting = await IndexDecision.find(approved)
    .sort({ decidedAt: 1 })
    .limit(WAITING_LIMIT)
    .lean();
  const creates = { ...(cluster ? { cluster: String(cluster) } : {}) };
  const createWaiting = await IndexCreateApproval.find(creates).sort({ approvedAt: 1 }).limit(WAITING_LIMIT).lean();
  const problem = botEnabled() ? scheduleProblem() : '';
  const next = botEnabled() && !problem ? nextRunAt() : null;
  return {
    enabled: config.autoDrop.enabled,
    createEnabled: config.autoCreate.enabled,
    createMaxPerRun: config.autoCreate.maxPerRun,
    createApprovedCount: await IndexCreateApproval.countDocuments(creates),
    createWaiting: createWaiting.map(createRow),
    problem,
    schedule: { time: config.autoDrop.time, timezone: config.autoDrop.timezone, maxPerRun: config.autoDrop.maxPerRun },
    nextRunAt: next ? next.toISOString() : null,
    cluster: cluster || '',
    approvedCount: await IndexDecision.countDocuments(approved),
    approvedTotal: await IndexDecision.countDocuments({ decision: 'APPROVED' }),
    waiting: waiting.map((d) => ({
      _id: d._id,
      cluster: d.cluster,
      clusterLabel: d.clusterLabel || clusters.getCluster(d.cluster)?.label || d.cluster,
      database: d.database,
      collectionName: d.collectionName,
      indexName: d.indexName,
      keys: d.keys,
      kind: d.kind,
      coveredBy: d.coveredBy || [],
      sizeBytes: d.sizeBytes ?? null,
      reason: d.reason || '',
      approvedBy: d.decidedBy?.userName || '',
      approvedAt: d.decidedAt || null,
    })),
    running: Boolean(running),
    lastRun: lastRuns.find((r) => !r.dryRun) || null,
    recentRuns: lastRuns.map(({ results, ...r }) => r),
  };
}

// Most rows of each approved list the dashboard shows; the counts have the totals.
const PENDING_LIMIT = 10;

/**
 * What is approved and waiting for the bot, for the dashboard: the drops and
 * creates, counted, with the newest few of each. Cheap — two small central
 * collections, no cluster is touched. `cluster` narrows it to one cluster.
 */
async function pending({ cluster = '' } = {}) {
  const scope = cluster ? { cluster: String(cluster) } : {};
  const drops = { decision: 'APPROVED', ...scope };
  const [dropCount, dropSize, dropRecent, createCount, createRecent] = await Promise.all([
    IndexDecision.countDocuments(drops),
    IndexDecision.aggregate([{ $match: drops }, { $group: { _id: null, bytes: { $sum: { $ifNull: ['$sizeBytes', 0] } } } }]),
    IndexDecision.find(drops).sort({ decidedAt: -1 }).limit(PENDING_LIMIT).lean(),
    IndexCreateApproval.countDocuments(scope),
    IndexCreateApproval.find(scope).sort({ approvedAt: -1 }).limit(PENDING_LIMIT).lean(),
  ]);
  const problem = botEnabled() ? scheduleProblem() : '';
  const next = botEnabled() && !problem ? nextRunAt() : null;
  return {
    total: dropCount + createCount,
    drops: {
      count: dropCount,
      sizeBytes: dropSize[0]?.bytes || 0,
      enabled: config.autoDrop.enabled,
      recent: dropRecent.map((d) => ({
        _id: d._id,
        cluster: d.cluster,
        clusterLabel: d.clusterLabel || clusters.getCluster(d.cluster)?.label || d.cluster,
        database: d.database,
        collectionName: d.collectionName,
        indexName: d.indexName,
        keys: d.keys,
        kind: d.kind,
        sizeBytes: d.sizeBytes ?? null,
        approvedBy: d.decidedBy?.userName || '',
        approvedAt: d.decidedAt || null,
      })),
    },
    creates: {
      count: createCount,
      enabled: config.autoCreate.enabled,
      recent: createRecent.map(createRow),
    },
    nextRunAt: next ? next.toISOString() : null,
    problem,
  };
}

/** POST …/auto-drop/run — a dry run by default; a real run only when asked. */
async function runNow({ dryRun = true, user }) {
  // While the bot is off, nothing here drops: the preview still works, so the
  // list can be checked before anyone decides to switch it on.
  if (!dryRun && !botEnabled()) {
    throw new ApiError(
      403,
      'The nightly bot is switched off (neither AUTO_DROP_ENABLED nor AUTO_CREATE_ENABLED is true) — only a dry run is allowed'
    );
  }
  if (running) throw new ApiError(409, 'The auto-drop bot is already running');
  const runKey = `manual:${Date.now()}`;
  running = run({ trigger: 'manual', dryRun, startedBy: user?.userName || 'unknown', runKey });
  try {
    return await running;
  } finally {
    running = null;
  }
}

module.exports = { start, status, pending, runNow, recheck, recheckCreate, createRow, wallClock, nextRunAt, BOT_USER };
