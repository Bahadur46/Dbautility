'use strict';

const dashboardService = require('../services/dashboardService');
const slowQueryService = require('../services/slowQueryService');
const indexHealthService = require('../services/indexHealthService');
const optimizationService = require('../services/optimizationService');
const insightsService = require('../services/insightsService');
const opCounterService = require('../services/opCounterService');
const autoDropService = require('../services/autoDropService');
const slowQueryCollectorService = require('../services/slowQueryCollectorService');
const OptimizationActivity = require('../models/OptimizationActivity');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { sendSuccess } = require('../utils/apiResponse');

/**
 * The DBA Optimization Dashboard, served under /api/dashboard/dba.
 *
 * Every read takes the same scope parameters, so changing the date filter or
 * the cluster in the UI is one parameter change applied uniformly rather than a
 * different contract per panel:
 *
 *   from, to    ISO instants. Either may be absent — "all time" has neither.
 *               Sent as instants rather than a preset name because the browser
 *               resolved them in the reader's timezone; a server recomputing
 *               "this week" from the word could disagree by a day.
 *   cluster     A cluster key, or absent/'all' for every cluster — which is the
 *               view the dashboard opens on.
 */
function scopeOf(req) {
  const { start, end } = dashboardService.parseBounds(req.query.from, req.query.to);
  return {
    clusterKey: dashboardService.parseClusterKey(req.query.cluster),
    start,
    end,
  };
}

/**
 * GET /api/dashboard/dba/summary
 * The KPI card totals, the same totals for the preceding period, and the
 * performance panel.
 */
const getSummary = asyncHandler(async (req, res) => {
  const scope = scopeOf(req);
  const previous = dashboardService.parseBounds(req.query.previousFrom, req.query.previousTo);

  const data = await dashboardService.getSummary({
    ...scope,
    previousStart: previous.start,
    previousEnd: previous.end,
  });

  return sendSuccess(res, { message: 'Optimisation summary fetched successfully', data });
});

/**
 * GET /api/dashboard/dba/activities
 * The recent-activity table, and the drill-down a KPI card opens via
 * `?activityType=`. Filtering happens here rather than in the browser so the
 * total and the page count describe the filtered set — a client-side filter
 * over one page would leave both wrong.
 */
const getActivities = asyncHandler(async (req, res) => {
  const { data, meta } = await dashboardService.getActivities({
    ...scopeOf(req),
    activityType: req.query.activityType,
    databaseName: req.query.database,
    collectionName: req.query.collection,
    status: req.query.status,
    indexType: req.query.indexType,
    search: req.query.search,
    linked: req.query.linked,
    page: req.query.page,
    limit: req.query.limit,
  });

  return sendSuccess(res, {
    message: `${meta.total} ${meta.total === 1 ? 'activity' : 'activities'} found`,
    data,
    meta,
  });
});

/**
 * GET /api/dashboard/dba/range-counts?ranges=[{"key","from","to"}]
 * The count behind each date card, in one request.
 */
const getRangeCounts = asyncHandler(async (req, res) => {
  let ranges;
  try {
    ranges = JSON.parse(req.query.ranges || '[]');
  } catch {
    throw ApiError.badRequest('ranges must be a JSON array of { key, from, to }');
  }

  const data = await dashboardService.getRangeCounts(ranges, {
    clusterKey: dashboardService.parseClusterKey(req.query.cluster),
  });

  return sendSuccess(res, { message: 'Range counts fetched successfully', data });
});

/**
 * GET /api/dashboard/dba/cluster-counts
 * How much of the current date range sits on each cluster — the numbers on the
 * cluster chips. Unscoped by cluster on purpose; see the service.
 */
const getClusterCounts = asyncHandler(async (req, res) => {
  const { start, end } = dashboardService.parseBounds(req.query.from, req.query.to);
  const data = await dashboardService.getClusterCounts({ start, end });
  return sendSuccess(res, { message: 'Cluster counts fetched successfully', data });
});

/**
 * POST /api/dashboard/dba/activities
 *
 * Record an optimisation the server cannot observe for itself.
 *
 * Index creates and drops are written automatically from the paths that perform
 * them, and must not be posted here — that would double-count them against
 * their own cards. What this endpoint is for is the other half of the work: a
 * slow query rewritten in application code, or an API endpoint made cheaper.
 * Nothing in the database changes when that happens, so there is no event for
 * the server to catch; the person who did it reports the before and after
 * numbers, and the dashboard can then account for the whole of the optimisation
 * effort rather than only the part that touched an index.
 */
const AUTOMATIC_TYPES = new Set(['INDEX_CREATED', 'INDEX_DROPPED']);

const createActivity = asyncHandler(async (req, res) => {
  const { activityType, subject } = req.body || {};

  const type = String(activityType || '').trim().toUpperCase();
  if (!OptimizationActivity.ACTIVITY_TYPES.includes(type)) {
    throw ApiError.badRequest(
      `activityType must be one of: ${OptimizationActivity.ACTIVITY_TYPES.join(', ')}`
    );
  }
  if (AUTOMATIC_TYPES.has(type)) {
    throw ApiError.badRequest(
      `${type} activities are recorded automatically when the index is created or dropped, ` +
        'and cannot be posted here — doing so would count the same change twice. ' +
        'Use POST /api/manual-indexes, the drop endpoint on a manual index, or ' +
        'the Query Executor instead.'
    );
  }
  if (!subject || !String(subject).trim()) {
    throw ApiError.badRequest('subject is required — the query, route or index that was optimised');
  }

  const status = req.body.status ? String(req.body.status).toUpperCase() : 'APPLIED';
  if (!OptimizationActivity.STATUSES.includes(status)) {
    throw ApiError.badRequest(`status must be one of: ${OptimizationActivity.STATUSES.join(', ')}`);
  }

  const activity = await optimizationService.record({
    activityType: type,
    databaseName: req.body.databaseName,
    collectionName: req.body.collectionName,
    subject: String(subject).trim(),
    subjectDetail: req.body.subjectDetail || null,
    before: req.body.before,
    after: req.body.after,
    status,
    notes: req.body.notes,
    user: req.user,
  });

  // The recording service swallows its own write errors so it can never break
  // the operation it describes. Here the write IS the operation, so a null
  // result has to be reported rather than answered with 201 and no record.
  if (!activity) {
    throw new ApiError(500, 'The optimisation activity could not be recorded — see the server log');
  }

  return sendSuccess(res, {
    statusCode: 201,
    message: 'Optimisation activity recorded',
    data: dashboardService.toRow(activity),
  });
});

/**
 * GET /api/dashboard/dba/filters/options
 * The values the table's dropdowns should offer, taken from what is actually
 * recorded rather than hard-coded in the client.
 */
const getFilterOptions = asyncHandler(async (req, res) => {
  // Unscoped by cluster: the dropdowns describe everything the dashboard can be
  // pointed at, so narrowing to one cluster cannot empty the very filters used
  // to get back out of it.
  const filter = dashboardService.baseFilter({});

  const [databases, collections, statuses] = await Promise.all([
    OptimizationActivity.distinct('databaseName', filter),
    OptimizationActivity.distinct('collectionName', filter),
    OptimizationActivity.distinct('status', filter),
  ]);

  return sendSuccess(res, {
    message: 'Filter options fetched successfully',
    data: {
      activityTypes: dashboardService.ACTIVITY_TYPES,
      databases: databases.filter(Boolean).sort(),
      collections: collections.filter(Boolean).sort(),
      statuses: statuses.filter(Boolean).sort(),
    },
  });
});

/**
 * GET /api/dashboard/dba/slow-queries
 * Profiler entries grouped by query shape, read-only. See slowQueryService.
 */
const getSlowQueries = asyncHandler(async (req, res) => {
  const result = await slowQueryService.getSlowQueries({
    ...scopeOf(req),
    minMs: req.query.minMs,
    search: req.query.search,
    tracked: req.query.tracked,
    database: req.query.database,
    page: req.query.page,
    limit: req.query.limit,
    source: req.query.source,
  });
  // Written directly: sendSuccess carries only data and meta, and the panel
  // needs the summary and the per-database sources beside them.
  return res.status(200).json({
    success: true,
    message: `${result.meta.total} slow query ${result.meta.total === 1 ? 'shape' : 'shapes'} found`,
    data: result.data,
    meta: result.meta,
    summary: result.summary,
    sources: result.sources,
  });
});

/**
 * GET /api/dashboard/dba/profiler/status
 * Each database's profiler level and system.profile state. Read-only.
 */
const getProfilerStatus = asyncHandler(async (req, res) => {
  const { data, summary } = await slowQueryService.getProfilerStatus({
    clusterKey: dashboardService.parseClusterKey(req.query.cluster),
    search: req.query.search,
  });
  return res.status(200).json({
    success: true,
    message: `${summary.on} of ${summary.databases} databases are profiling`,
    data,
    summary,
  });
});

/**
 * GET /api/dashboard/dba/index-health?cluster&database&search&minDays
 * Unused and redundant indexes, and the heaviest collections. Read-only.
 */
const getIndexHealth = asyncHandler(async (req, res) => {
  const { data, summary, sources, scan } = await indexHealthService.getIndexHealth({
    clusterKey: dashboardService.parseClusterKey(req.query.cluster),
    database: req.query.database,
    search: req.query.search,
    minDays: req.query.minDays,
    refresh: req.query.refresh,
  });
  return res.status(200).json({
    success: true,
    message:
      scan.status === 'running'
        ? 'Reading index statistics — this takes a few minutes on a large cluster'
        : `${summary.unusedCount} unused and ${summary.redundantCount} redundant indexes found`,
    data,
    summary,
    sources,
    scan,
  });
});

/** The write routes below are admin-only, as their frontend callers state. */
function requireAdmin(req, what) {
  if (!req.user?.isAdmin) throw new ApiError(403, `Only an administrator can ${what}`);
}

/**
 * POST /api/dashboard/dba/profiler/level { cluster, database, level: 0|1, slowms, reason }
 * Turns one database's profiler on or off. Admin only; audited.
 */
const setProfilerLevel = asyncHandler(async (req, res) => {
  requireAdmin(req, 'change database profiling');
  const { cluster, database, level, slowms, reason } = req.body || {};
  const data = await slowQueryService.setProfilerLevel({
    clusterKey: String(cluster || ''),
    database,
    level,
    slowms,
    reason,
    user: req.user,
    req,
  });
  return res.status(200).json({ success: true, message: 'Profiler level changed', data, ...data });
});

/** A body or query flag: true / 'true' / '1'. Anything else is false. */
const isTrue = (v) => v === true || v === 'true' || v === '1' || v === 1;

/**
 * GET /api/dashboard/dba/collscan-stats?from&to&cluster&minMs&source=log|profiler
 * The COLLSCAN share of the slow queries in scope. Read-only.
 */
const getCollscanStats = asyncHandler(async (req, res) => {
  const { data, meta } = await slowQueryService.getCollscanStats({
    ...scopeOf(req),
    minMs: req.query.minMs,
    source: req.query.source,
  });
  return res.status(200).json({
    success: true,
    message: 'Collection scan statistics fetched successfully',
    data,
    meta,
  });
});

/**
 * GET /api/dashboard/dba/slow-log?from&to&cluster&minMs&limit
 * Every slow query shape in the server log, top ones by total time. Read-only.
 */
const getSlowLog = asyncHandler(async (req, res) => {
  const { data, meta } = await slowQueryService.getSlowLog({
    ...scopeOf(req),
    minMs: req.query.minMs,
    limit: req.query.limit,
  });
  return res.status(200).json({ success: true, message: 'Slow query log fetched successfully', data, meta });
});

/**
 * GET /api/dashboard/dba/executed?cluster&hours
 * Every operation that hit each cluster in the last N hours (default 12),
 * from sampled serverStatus counters. Read-only.
 */
const getExecuted = asyncHandler(async (req, res) => {
  const { data, meta } = await opCounterService.getExecuted({
    clusterKey: scopeOf(req).clusterKey,
    hours: req.query.hours,
  });
  return res.status(200).json({ success: true, message: 'Executed operations fetched successfully', data, meta });
});

/**
 * GET /api/dashboard/dba/trends?cluster&hours
 * One cluster's operations, latency, connections and cache over the last N
 * hours (default 24), from the same sampled serverStatus readings. Read-only.
 */
const getTrends = asyncHandler(async (req, res) => {
  const { data, meta } = await opCounterService.getTrends({
    clusterKey: scopeOf(req).clusterKey,
    hours: req.query.hours,
  });
  return res.status(200).json({ success: true, message: 'Trends fetched successfully', data, meta });
});

/**
 * GET /api/dashboard/dba/insights?from&to&cluster&minMs&minDays
 * The slow / COLLSCAN / unused-index / recommendation row. Read-only, cached.
 */
const getInsights = asyncHandler(async (req, res) => {
  const { data, meta } = await insightsService.getInsights({
    ...scopeOf(req),
    minMs: req.query.minMs,
    minDays: req.query.minDays,
  });
  return res.status(200).json({ success: true, message: 'Insights fetched successfully', data, meta });
});

/**
 * GET /api/dashboard/dba/pending-approvals?cluster
 * Index drops and builds approved for the nightly bot, not yet run. Read-only.
 */
const getPendingApprovals = asyncHandler(async (req, res) => {
  const data = await autoDropService.pending({ cluster: req.query.cluster || '' });
  return sendSuccess(res, { message: `${data.total} approval${data.total === 1 ? '' : 's'} pending`, data });
});

/**
 * POST /api/dashboard/dba/index-health/decisions
 * { cluster, database, collection, indexName, decision, reason, kind?, minDays? }
 * Records an Approve or Ignore and an audit entry. Drops nothing. Admin only.
 */
const setIndexDecision = asyncHandler(async (req, res) => {
  requireAdmin(req, 'approve or ignore an index');
  const { cluster, database, collection, indexName, decision, reason, kind, minDays } = req.body || {};
  if (!cluster || !database || !collection || !indexName) {
    throw ApiError.badRequest('cluster, database, collection and indexName are required');
  }
  const data = await indexHealthService.setDecision({
    clusterKey: String(cluster),
    database: String(database),
    collection: String(collection),
    indexName: String(indexName),
    kind,
    decision,
    reason,
    minDays,
    user: req.user,
    req,
  });
  insightsService._cache.clear();
  return sendSuccess(res, {
    message: `Index "${indexName}" ${decision === 'APPROVED' ? 'approved for drop' : 'ignored'}`,
    data,
  });
});

/** DELETE /api/dashboard/dba/index-health/decisions/:id — take a decision back. Admin only. */
const clearIndexDecision = asyncHandler(async (req, res) => {
  requireAdmin(req, 'revoke an index decision');
  const data = await indexHealthService.clearDecision({ id: req.params.id, user: req.user, req });
  insightsService._cache.clear();
  return sendSuccess(res, { message: 'Decision revoked', data });
});

/** GET /api/dashboard/dba/index-health/auto-drop?cluster — the nightly bot's status. */
const getAutoDrop = asyncHandler(async (req, res) => {
  const data = await autoDropService.status({ cluster: req.query.cluster || '' });
  return sendSuccess(res, { message: 'Auto-drop status fetched successfully', data });
});

/**
 * POST /api/dashboard/dba/index-health/auto-drop/run { dryRun }
 * A dry run unless dryRun is explicitly false. A real run is admin only.
 */
const runAutoDrop = asyncHandler(async (req, res) => {
  const dryRun = !(req.body && (req.body.dryRun === false || req.body.dryRun === 'false'));
  if (!dryRun) requireAdmin(req, 'run the auto-drop bot for real');
  const data = await autoDropService.runNow({ dryRun, user: req.user });
  insightsService._cache.clear();
  return sendSuccess(res, { message: dryRun ? 'Auto-drop dry run finished' : 'Auto-drop run finished', data });
});

/** GET /api/dashboard/dba/long-queries/auto-track — the slow-query collector's status. */
const getAutoTrack = asyncHandler(async (req, res) => {
  return sendSuccess(res, { message: 'Auto-track status fetched successfully', data: slowQueryCollectorService.status() });
});

/**
 * POST /api/dashboard/dba/long-queries/auto-track/run { cluster?, dryRun? }
 * A dry run answers with what it would add; a real run answers with the
 * status after it. Admin only.
 */
const runAutoTrack = asyncHandler(async (req, res) => {
  requireAdmin(req, 'run the slow-query collector');
  const clusterKey = req.body?.cluster ? String(req.body.cluster) : '';
  if (isTrue(req.body?.dryRun)) {
    const data = await slowQueryCollectorService.preview({ clusterKey });
    return sendSuccess(res, { message: 'Auto-track dry run finished', data });
  }
  await slowQueryCollectorService.runNow({ trigger: 'manual', clusterKey });
  return sendSuccess(res, { message: 'Auto-track run finished', data: slowQueryCollectorService.status() });
});

module.exports = {
  getCollscanStats,
  getSlowLog,
  getExecuted,
  getTrends,
  getInsights,
  getPendingApprovals,
  setIndexDecision,
  clearIndexDecision,
  getAutoDrop,
  runAutoDrop,
  getAutoTrack,
  runAutoTrack,
  getIndexHealth,
  getProfilerStatus,
  setProfilerLevel,
  getSlowQueries,
  getSummary,
  getActivities,
  getRangeCounts,
  getClusterCounts,
  createActivity,
  getFilterOptions,
};
