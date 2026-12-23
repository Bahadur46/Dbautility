'use strict';

const clusters = require('../config/clusters');
const slowQueryService = require('./slowQueryService');
const indexHealthService = require('./indexHealthService');
const autoDropService = require('./autoDropService');
const ApiError = require('../utils/ApiError');

/**
 * The dashboard's four-figure row — slow queries, collection scans, unused
 * indexes, recommendations — in one read-only call.
 *
 * It has to be fast, because the dashboard waits on it, so it does only cheap
 * reads:
 *
 *   - Slow queries and scans come from each cluster's getLog buffer: one
 *     command per cluster, no profiler sweep across every database.
 *   - Unused and redundant indexes come ONLY from the index-health scan already
 *     cached for a cluster. A full index sweep is minutes of work on the
 *     customer's server; the dashboard must never be the thing that starts one.
 *
 * A source that cannot be read is not an error: its section comes back
 * `ok: false` or `null`, and `meta.partial` names it, so the row shows what it
 * has instead of failing whole.
 *
 * Answers are cached per scope for a minute. A dashboard left open, several
 * people on it, a refresh bumping every panel — none of that should turn into
 * one getLog per cluster per click.
 */

const DEFAULT_MIN_MS = 100;
const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 100;

// scope key -> { at, promise }
const cache = new Map();

function keyOf({ clusterKey, start, end, minMs, minDays }) {
  const iso = (d) => (d ? new Date(d).toISOString() : '');
  return [clusterKey || '*', iso(start), iso(end), minMs, minDays].join('|');
}

/** Slow queries and scans, from the server log of every cluster in scope. */
async function readSlow({ clusterKey, start, end, minMs }, partial) {
  const { all, scans, trackedOf, results } = await slowQueryService.readCollscanGroups({
    clusterKey,
    start,
    end,
    minMs,
    source: 'log',
  });

  const sources = results.map((r) => r.source);
  const failed = sources.filter((s) => !s.ok);
  failed.forEach((s) => partial.push(`log:${s.cluster}:${s.error || 'unreadable'}`));
  if (sources.some((s) => s.ok && s.capped)) partial.push('log:capped');

  // Nothing read at all is "we do not know", not "nothing is slow".
  const ok = sources.length > 0 && failed.length < sources.length;
  const count = (groups) => groups.reduce((n, g) => n + g.count, 0);

  return {
    slowQueries: {
      shapes: ok ? all.length : null,
      executions: ok ? count(all) : null,
      source: ok ? 'log' : 'none',
      ok,
      error: ok ? null : failed.map((s) => `${s.cluster}: ${s.error}`).join('; ') || 'No cluster to read',
    },
    collscan: {
      shapes: ok ? scans.length : null,
      executions: ok ? count(scans) : null,
      untrackedShapes: ok ? scans.filter((g) => !trackedOf(g)).length : null,
    },
    untrackedSlow: ok ? all.filter((g) => !trackedOf(g)).length : null,
  };
}

/** Unused and redundant indexes, summed over the cached scans in scope. */
async function readIndexes({ clusterKey, minDays }, partial) {
  const inScope = clusters.clusters.filter((c) => !clusterKey || c.key === clusterKey);
  const read = await Promise.all(
    inScope.map(async (c) => ({ cluster: c, ...(await indexHealthService.getCachedSummary(c.key, { minDays })) }))
  );
  const withScan = read.filter((r) => r.summary);
  read.filter((r) => !r.summary).forEach((r) => partial.push(`indexHealth:no-scan:${r.cluster.key}`));

  const total = (field) => (withScan.length ? withScan.reduce((n, r) => n + (r.summary[field] || 0), 0) : null);
  const generated = withScan.map((r) => r.scan.generatedAt).filter(Boolean).sort();
  const status =
    inScope.length === 1
      ? read[0].scan.status
      : !withScan.length
        ? 'none'
        : withScan.length < inScope.length
          ? 'partial'
          : 'ready';

  return {
    unusedIndexes: {
      count: total('unusedCount'),
      sizeBytes: total('unusedBytes'),
      minDays,
      countersTooYoung: total('youngCount'),
      // The oldest reading in the sum — the figure is only as fresh as that.
      scan: { status, generatedAt: generated[0] || null },
    },
    redundantIndexes: { count: total('redundantCount'), sizeBytes: total('redundantBytes') },
    ignoredIndexes: total('ignoredCount'),
  };
}

/** Indexes approved and waiting for the nightly bot — current state, not dated. */
async function readApprovals({ clusterKey }, partial) {
  try {
    return await autoDropService.pending({ cluster: clusterKey || '' });
  } catch (err) {
    partial.push(`approvals:${err.message || 'unreadable'}`);
    return null;
  }
}

async function build(scope) {
  const partial = [];
  if (!clusters.clusters.length) partial.push('clusters:none');

  const [slow, indexes, approvals] = await Promise.all([
    readSlow(scope, partial),
    readIndexes(scope, partial),
    readApprovals(scope, partial),
  ]);

  // Every figure a reader could act on. An unknown part adds nothing, and is
  // already named in `partial`.
  const breakdown = {
    unusedIndexes: indexes.unusedIndexes.count || 0,
    redundantIndexes: indexes.redundantIndexes.count || 0,
    collscanShapes: slow.collscan.shapes || 0,
    untrackedSlowQueries: slow.untrackedSlow || 0,
  };
  // Shown beside the breakdown, never added into it: an ignored index is one
  // somebody decided is not work. (Approved ones still count — the drop is still to do.)
  const ignoredIndexes = indexes.ignoredIndexes || 0;

  return {
    data: {
      slowQueries: slow.slowQueries,
      collscan: slow.collscan,
      unusedIndexes: indexes.unusedIndexes,
      redundantIndexes: indexes.redundantIndexes,
      recommendations: {
        total: Object.values(breakdown).reduce((n, v) => n + v, 0),
        breakdown: { ...breakdown, ignoredIndexes },
      },
      // Approved on Index Health / Long Queries, waiting for the nightly bot.
      // Null when it could not be read (named in `partial`).
      pendingApprovals: approvals,
    },
    meta: {
      minMs: scope.minMs,
      from: scope.start ? new Date(scope.start).toISOString() : null,
      to: scope.end ? new Date(scope.end).toISOString() : null,
      cluster: scope.clusterKey || '',
      collectedAt: new Date().toISOString(),
      partial,
    },
  };
}

/** GET /dashboard/dba/insights */
async function getInsights({ clusterKey, start, end, minMs, minDays }) {
  if (clusterKey === 'unassigned') throw ApiError.badRequest('Insights are read per cluster');
  const min = minMs === undefined || minMs === '' ? DEFAULT_MIN_MS : Number(minMs);
  if (!Number.isFinite(min) || min < 0) throw ApiError.badRequest('minMs must be a non-negative number');
  const days =
    minDays === undefined || minDays === '' ? indexHealthService.DEFAULT_MIN_DAYS : Number(minDays);
  if (!Number.isFinite(days) || days < 0) throw ApiError.badRequest('minDays must be a non-negative number');

  const scope = { clusterKey, start, end, minMs: min, minDays: days };
  const key = keyOf(scope);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise;

  // The promise is cached, not the answer, so requests that arrive while one
  // is in flight share it instead of each reading every cluster's log.
  const promise = build(scope);
  cache.set(key, { at: Date.now(), promise });
  promise.catch(() => cache.delete(key));
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return promise;
}

module.exports = { getInsights, _cache: cache };
