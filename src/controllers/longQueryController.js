'use strict';

const longQueryService = require('../services/longQueryService');
const optimizationService = require('../services/optimizationService');
const dashboardService = require('../services/dashboardService');
const OptimizationActivity = require('../models/OptimizationActivity');
const { activeCluster, runWithCluster } = require('../config/clusterConnections');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { sendSuccess } = require('../utils/apiResponse');
const IndexCreateApproval = require('../models/IndexCreateApproval');
const auditService = require('../services/auditService');
const clusters = require('../config/clusters');

/**
 * Long queries: diagnose one, record it, and close it once it is fixed.
 *
 * The three endpoints are one workflow, and the split between them is the point:
 *
 *   analyze   read-only. Paste the operation document, get the diagnosis and
 *             the index it wants. Nothing is written, so it can be run against
 *             anything without leaving a trail of half-finished work.
 *   record    the query is real and worth fixing. It is written PENDING, with
 *             the "before" measurements taken from the operation document
 *             rather than typed, so the baseline is the server's own numbers.
 *   resolve   it has been fixed. The "after" measurements complete the record,
 *             the improvement is computed from the two, and the dashboard's
 *             Long Queries card and performance panel account for it.
 *
 * PENDING is deliberate: a long query that has been found but not yet fixed is
 * still worth having on the board. It is counted on the card — the work exists
 * — but the performance panel averages only APPLIED rows, so an unfinished one
 * can never flatter the improvement figure.
 */

// The two categories a person reports and later resolves. Index work is
// recorded automatically at the moment it happens and is complete on arrival.
const RESOLVABLE = new Set(['LONG_QUERY', 'API_OPTIMIZATION']);

/**
 * POST /api/dashboard/dba/long-queries/analyze
 *
 * Body: the operation document itself, or `{ op: <document> }`. A
 * `db.currentOp()` entry, a `system.profile` row and a slow-query log line all
 * work — they describe the same thing in slightly different words.
 */
const analyzeLongQuery = asyncHandler(async (req, res) => {
  const op = req.body && req.body.op ? req.body.op : req.body;
  const data = longQueryService.analyze(op);

  return sendSuccess(res, {
    message: data.findings.length
      ? `${data.findings.length} ${data.findings.length === 1 ? 'finding' : 'findings'} on ${data.namespace}`
      : `No obvious problem found on ${data.namespace}`,
    data,
  });
});

/**
 * POST /api/dashboard/dba/long-queries
 *
 * Record a long query as work to be done. Body: `{ op, notes?, status? }`.
 */
const recordLongQuery = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const op = body.op || body;
  const analysis = longQueryService.analyze(op);

  const type = String(body.activityType || 'LONG_QUERY').toUpperCase();
  if (!RESOLVABLE.has(type)) {
    throw ApiError.badRequest(`activityType must be one of: ${[...RESOLVABLE].join(', ')}`);
  }

  // PENDING unless the caller says the fix is already in place.
  const status = String(body.status || 'PENDING').toUpperCase();
  if (!OptimizationActivity.STATUSES.includes(status)) {
    throw ApiError.badRequest(`status must be one of: ${OptimizationActivity.STATUSES.join(', ')}`);
  }

  // The same query shape already on the board is the same task. Recording it
  // again — easy from the slow query panel — would count it twice.
  if (type === 'LONG_QUERY' && analysis.queryHash) {
    const cluster = activeCluster();
    const existing = await OptimizationActivity.findOne({
      activityType: 'LONG_QUERY',
      status: { $ne: 'IGNORED' },
      cluster: cluster ? cluster.key : '',
      'subjectDetail.queryHash': analysis.queryHash,
    }).sort({ timestamp: -1 });
    if (existing) {
      return sendSuccess(res, {
        statusCode: 200,
        message: 'This query is already on the board',
        data: { activity: dashboardService.toRow(existing), analysis, duplicate: true },
      });
    }
  }

  const activity = await optimizationService.record({
    activityType: type,
    databaseName: analysis.databaseName,
    collectionName: analysis.collectionName,
    subject: body.subject || analysis.subject,
    // The recommendation and the plan travel with the record, so whoever picks
    // it up later does not have to re-derive what was already worked out.
    subjectDetail: {
      queryHash: analysis.queryHash,
      match: longQueryService.parseOp(op).match,
      // Kept so an index built later can be matched to this query by its fields.
      sort: longQueryService.parseOp(op).sort,
      plan: analysis.plan,
      recommendedIndex: analysis.recommendedIndex,
      findings: analysis.findings,
      // The whole query as it ran, for the View popup and to re-run it.
      command: longQueryService.fullCommand(op),
    },
    before: analysis.before,
    status,
    notes: body.notes || '',
    user: req.user,
  });

  if (!activity) {
    throw new ApiError(500, 'The long query could not be recorded — see the server log');
  }

  // Indexes already built on this collection for this query belong to it, so
  // the dashboard counts the query once rather than once plus each index.
  const indexCount =
    type === 'LONG_QUERY' ? await optimizationService.autoLinkLongQuery(activity) : 0;

  return sendSuccess(res, {
    statusCode: 201,
    message:
      status === 'PENDING'
        ? 'Long query recorded. Resolve it once the fix is in place to record the improvement.'
        : 'Long query recorded',
    data: { activity: { ...dashboardService.toRow(activity), indexCount }, analysis },
  });
});

/**
 * POST /api/dashboard/dba/api-optimizations
 *
 * Record an API endpoint that was, or is about to be, made cheaper.
 *
 * There is no operation document to parse here, and that is the whole
 * difference from a long query. A slow query is something MongoDB observed and
 * described; an API call is measured from outside the database — the route, and
 * what a request costs. So the measurements are given rather than parsed, and
 * the route is the subject.
 *
 * It closes through the same resolve endpoint, because "what does it cost now"
 * is the same question whichever kind of work was done.
 */
/**
 * A pasted endpoint, split into the parts worth keeping apart.
 *
 * A whole URL is what anyone actually has to hand — copied from a browser, a
 * log, or the network tab — so it is accepted as typed. But the *identity* of
 * the endpoint is its path: `?tabErpID=3435` is one request, not a different
 * API, and keeping the query string in the subject would file every call to the
 * same endpoint as its own separate piece of work, so the dashboard could never
 * say "this endpoint was optimised".
 *
 * The full URL is kept alongside, because the parameters are exactly what
 * someone reproducing the slow call needs.
 */
function splitEndpoint(input) {
  const raw = String(input || '').trim();
  if (!/^https?:\/\//i.test(raw)) {
    // Already a path. Anything after "?" is still a sample, not an identity.
    const [path, query] = raw.split('?');
    return {
      route: path || raw,
      url: raw,
      host: '',
      queryParams: query ? Object.fromEntries(new URLSearchParams(query)) : null,
    };
  }

  try {
    // A space in a value — "tabName=Godown Summary" — is not legal in a URL and
    // WHATWG parsing encodes it rather than rejecting it, which is what makes
    // pasting from a browser bar work at all.
    const url = new URL(raw);
    const queryParams = Object.fromEntries(url.searchParams);
    return {
      route: url.pathname,
      url: raw,
      host: url.host,
      queryParams: Object.keys(queryParams).length ? queryParams : null,
    };
  } catch {
    throw ApiError.badRequest(`"${raw}" could not be read as a URL or a path`);
  }
}

const recordApiOptimization = asyncHandler(async (req, res) => {
  const body = req.body || {};

  const given = String(body.route || body.subject || '').trim();
  if (!given) {
    throw ApiError.badRequest('route is required — the endpoint that was optimised');
  }
  const endpoint = splitEndpoint(given);
  const route = endpoint.route;
  const method = String(body.method || '').trim().toUpperCase();

  const status = String(body.status || 'IN_PROGRESS').toUpperCase();
  if (!OptimizationActivity.STATUSES.includes(status)) {
    throw ApiError.badRequest(`status must be one of: ${OptimizationActivity.STATUSES.join(', ')}`);
  }

  // A baseline is welcome but not demanded. The board's first job is to say
  // which endpoints are being worked on and for whom; insisting on a timing
  // before an entry can exist would keep the work off the board until someone
  // had measured it, which is exactly backwards. Without one the row simply
  // carries no improvement — a blank, never a zero.
  const before = optimizationService.measurement(body.before);

  // An "after" at record time is allowed: work already finished when someone
  // gets round to logging it should not have to be filed twice.
  const after = body.after ? optimizationService.measurement(body.after) : null;

  const activity = await optimizationService.record({
    activityType: 'API_OPTIMIZATION',
    databaseName: body.databaseName,
    collectionName: body.collectionName,
    clientName: body.clientName,
    // The method belongs in front of the path, the way anyone would say it.
    subject: method ? `${method} ${route}` : route,
    subjectDetail: {
      route,
      method: method || null,
      // The call as it was actually given, with its parameters. The subject
      // above identifies the endpoint; this is what reproduces the slow request.
      url: endpoint.url !== route ? endpoint.url : null,
      host: endpoint.host || null,
      queryParams: endpoint.queryParams,
      // What the endpoint was doing that cost the time, when it is known.
      dependsOn: body.dependsOn || null,
    },
    before,
    after,
    // A row with an "after" is live by definition; without one it stays wherever
    // the board put it.
    status: after && after.executionTimeMs !== null ? 'APPLIED' : status,
    notes: body.notes || '',
    user: req.user,
  });

  if (!activity) {
    throw new ApiError(500, 'The API optimisation could not be recorded — see the server log');
  }

  const row = dashboardService.toRow(activity);
  return sendSuccess(res, {
    statusCode: 201,
    message:
      row.improvementPct === null
        ? 'API optimisation recorded. Resolve it once the change is live to record the improvement.'
        : `API optimisation recorded — ${row.beforeMs} ms to ${row.afterMs} ms, ${row.improvementPct}% faster.`,
    data: row,
  });
});

/**
 * POST /api/dashboard/dba/long-queries/:id/resolve
 *
 * Close a recorded query with what it costs now. Body is either `{ op }` — the
 * same operation document taken again after the fix — or `{ after: {...} }`
 * with the measurements directly.
 */
const resolveLongQuery = asyncHandler(async (req, res) => {
  const body = req.body || {};

  const activity = await OptimizationActivity.findById(req.params.id);
  if (!activity) throw ApiError.notFound('That optimisation activity does not exist');

  if (!RESOLVABLE.has(activity.activityType)) {
    throw ApiError.badRequest(
      `A ${activity.activityType} activity is recorded complete at the moment it happens, ` +
        'so there is nothing to resolve.'
    );
  }

  // Either shape is accepted, but one of them has to be there: resolving with
  // no measurement would mark the work done while leaving the dashboard unable
  // to say what it bought.
  let after = null;
  if (body.op) {
    after = longQueryService.toMeasurement(longQueryService.parseOp(body.op));
  } else if (body.after && typeof body.after === 'object') {
    after = optimizationService.measurement(body.after);
  } else {
    throw ApiError.badRequest(
      'Send either { op: <the operation document after the fix> } or { after: { executionTimeMs, … } }'
    );
  }

  if (after.executionTimeMs === null) {
    throw ApiError.badRequest(
      'The "after" measurement has no execution time, so no improvement could be computed'
    );
  }

  activity.after = after;
  activity.status = String(body.status || 'APPLIED').toUpperCase();
  if (!OptimizationActivity.STATUSES.includes(activity.status)) {
    throw ApiError.badRequest(`status must be one of: ${OptimizationActivity.STATUSES.join(', ')}`);
  }
  if (body.notes) activity.notes = String(body.notes).slice(0, 1000);
  // `improvementPercent` is recomputed by the model's own pre-validate hook, so
  // it is never accepted from the caller and cannot disagree with the two
  // measurements printed beside it.
  await activity.save();

  // The indexes that fixed it. Linking them is what keeps the dashboard from
  // counting one fixed query as three pieces of work when it took two indexes.
  let indexCount = 0;
  if (activity.activityType === 'LONG_QUERY') {
    const manualIndexIds = body.manualIndexIds || [];
    const activityIds = body.indexActivityIds || [];
    // The plan after the fix names the index it used; an index of that name on
    // the same collection, not yet claimed by another task, is linked too, so
    // the common case needs nothing from the caller.
    if (after.indexUsed) {
      const used = await OptimizationActivity.find({
        activityType: 'INDEX_CREATED',
        cluster: activity.cluster,
        databaseName: activity.databaseName,
        collectionName: activity.collectionName,
        subject: after.indexUsed,
        longQueryId: null,
      }).select('_id');
      activityIds.push(...used.map((d) => String(d._id)));
    }
    await optimizationService.linkIndexesToLongQuery(activity._id, {
      activityIds,
      manualIndexIds,
    });
    // Plus any index on the same collection nobody named.
    indexCount = await optimizationService.autoLinkLongQuery(activity);
  }

  const row = { ...dashboardService.toRow(activity), indexCount };
  return sendSuccess(res, {
    message:
      row.improvementPct === null
        ? 'Resolved.'
        : `Resolved — ${row.beforeMs} ms to ${row.afterMs} ms, ${row.improvementPct}% faster.`,
    data: row,
  });
});

/**
 * POST /api/dashboard/dba/optimizations/:id/status
 *
 * Move a row along the board — In progress, To be tested, Done.
 *
 * Separate from resolve because the two say different things. Resolve reports
 * what the work bought and needs a measurement; this reports where it has got
 * to and needs none. Marking something Done with no "after" is allowed: plenty
 * of work is finished without anyone timing it, and refusing to let the board
 * say so would only push people to invent a number.
 */
/**
 * GET /api/dashboard/dba/long-queries/stats
 *
 * Total, Indexed/Done, Ignored and Pending for the Long Queries page, counted
 * over every long query rather than the page on screen. Done is a query whose
 * fix is written — applied (APPLIED) or waiting on testing (TO_BE_TESTED);
 * Pending is anything still being worked on (PENDING, IN_PROGRESS). A status
 * belongs to exactly one of the two lists, so the two tiles never count the
 * same row twice. REVERTED and FAILED count toward the total only.
 *
 * The same endpoint serves the API Optimizations page with ?activityType=
 * API_OPTIMIZATION, and that page shows the board itself rather than a
 * fixed/open split: In progress, To be tested, Done. Those three come back as
 * `inProgress`, `toBeTested` and `done`, one status each, so a row appears
 * under exactly one heading — which is why `done` is APPLIED alone and not the
 * wider `indexed` the Long Queries tile reads, where To be tested has no
 * column of its own to sit in.
 */
const DONE_STATUSES = ['APPLIED', 'TO_BE_TESTED'];
const PENDING_STATUSES = ['PENDING', 'IN_PROGRESS'];

const longQueryStats = asyncHandler(async (req, res) => {
  const type = String(req.query.activityType || 'LONG_QUERY').toUpperCase();
  // Optional ?from= &to= &cluster=, so the Dashboard can count over its own
  // window and cluster. With none, every long query is counted.
  const { start, end } = dashboardService.parseBounds(req.query.from, req.query.to);
  const match = dashboardService.baseFilter({
    clusterKey: dashboardService.parseClusterKey(req.query.cluster),
    start,
    end,
    activityType: type,
  });
  const rows = await OptimizationActivity.aggregate([
    { $match: match },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r.count]));

  // Indexes linked to these queries, split by where each query stands. A query
  // counts once however many indexes it took, and only a done one is "fixed":
  // an ignored or still-open query with a linked index was not fixed by it.
  const tasks = await OptimizationActivity.find(match).select('_id status').lean();
  const statusOf = new Map(tasks.map((t) => [String(t._id), t.status]));
  const perQuery = await OptimizationActivity.aggregate([
    { $match: { activityType: 'INDEX_CREATED', longQueryId: { $in: tasks.map((t) => t._id) } } },
    { $group: { _id: '$longQueryId', indexes: { $sum: 1 } } },
  ]);
  // The same counts per cluster, for the card's cluster-wise split. Every
  // configured cluster in scope is listed, a quiet one with zeros, so the split
  // always reads as "all clusters" rather than "the ones that had work".
  const clusterRows = await OptimizationActivity.aggregate([
    { $match: match },
    {
      $group: {
        _id: { cluster: '$cluster', status: '$status' },
        label: { $last: '$clusterLabel' },
        count: { $sum: 1 },
        auto: { $sum: { $cond: [{ $eq: ['$subjectDetail.source', 'auto'] }, 1, 0] } },
      },
    },
  ]);
  const clusterKey = dashboardService.parseClusterKey(req.query.cluster);
  const perCluster = new Map(
    clusters.listAll()
      .filter((c) => !clusterKey || c.key === clusterKey)
      .map((c) => [c.key, { key: c.key, label: c.label, total: 0, pending: 0, ignored: 0, done: 0, auto: 0 }])
  );
  for (const r of clusterRows) {
    const key = r._id.cluster || '';
    if (!perCluster.has(key)) {
      perCluster.set(key, { key, label: r.label || key || 'Unassigned', total: 0, pending: 0, ignored: 0, done: 0, auto: 0 });
    }
    const c = perCluster.get(key);
    c.total += r.count;
    c.auto += r.auto;
    if (PENDING_STATUSES.includes(r._id.status)) c.pending += r.count;
    else if (DONE_STATUSES.includes(r._id.status)) c.done += r.count;
    else if (r._id.status === 'IGNORED') c.ignored += r.count;
  }
  const byCluster = [...perCluster.values()];

  const bucket = () => ({ queries: 0, indexes: 0 });
  const withIndex = { done: bucket(), open: bucket(), ignored: bucket(), maxIndexesPerQuery: 0 };
  for (const row of perQuery) {
    const status = statusOf.get(String(row._id));
    const key = DONE_STATUSES.includes(status)
      ? 'done'
      : PENDING_STATUSES.includes(status)
        ? 'open'
        : status === 'IGNORED'
          ? 'ignored'
          : null; // REVERTED / FAILED: in the max only.
    if (key) {
      withIndex[key].queries += 1;
      withIndex[key].indexes += row.indexes;
    }
    withIndex.maxIndexesPerQuery = Math.max(withIndex.maxIndexesPerQuery, row.indexes);
  }

  const data = {
    total: rows.reduce((sum, r) => sum + r.count, 0),
    indexed: DONE_STATUSES.reduce((sum, s) => sum + (by[s] || 0), 0),
    ignored: by.IGNORED || 0,
    pending: PENDING_STATUSES.reduce((sum, s) => sum + (by[s] || 0), 0),
    // Done queries only, kept for existing callers; withIndex has the full split.
    resolvedWithIndex: withIndex.done.queries,
    indexesCreated: withIndex.done.indexes,
    withIndex,
    // The board, for the API Optimizations page. One status each — see above.
    inProgress: by.IN_PROGRESS || 0,
    toBeTested: by.TO_BE_TESTED || 0,
    done: by.APPLIED || 0,
    // [{ key, label, total, pending, ignored, done, auto }] — pending/done use
    // the same status groups as the card; auto = added by the collector.
    byCluster,
  };
  return sendSuccess(res, {
    message: type === 'API_OPTIMIZATION' ? 'API optimisation counts' : 'Long query counts',
    data,
  });
});

/**
 * GET /api/dashboard/dba/optimizations/:id
 *
 * One row in full, for the list's View button.
 *
 * It returns the same `toRow` shape the table already renders rather than the
 * raw document, so the detail view and the row behind it can never disagree
 * about a number — and the fields the table has no column for (subjectDetail,
 * the full before/after measurements, notes) come along, which is the whole
 * reason for opening a row.
 */
const getOptimization = asyncHandler(async (req, res) => {
  const activity = await OptimizationActivity.findById(req.params.id);
  if (!activity) throw ApiError.notFound('That optimisation activity does not exist');

  return sendSuccess(res, {
    message: 'Optimisation activity',
    data: dashboardService.toRow(activity),
  });
});

const setStatus = asyncHandler(async (req, res) => {
  const next = String((req.body || {}).status || '').toUpperCase();
  if (!OptimizationActivity.STATUSES.includes(next)) {
    throw ApiError.badRequest(`status must be one of: ${OptimizationActivity.STATUSES.join(', ')}`);
  }

  const activity = await OptimizationActivity.findById(req.params.id);
  if (!activity) throw ApiError.notFound('That optimisation activity does not exist');

  activity.status = next;
  if (req.body.clientName !== undefined) {
    activity.clientName = String(req.body.clientName).trim().slice(0, 200);
  }
  if (req.body.notes !== undefined) activity.notes = String(req.body.notes).slice(0, 1000);
  await activity.save();

  // An ignored query was not fixed, so the indexes linked to it were not its
  // fix: they are released and count as other indexes. Reopening the query
  // does not claim them back — relinking is a deliberate act.
  if (activity.activityType === 'LONG_QUERY' && next === 'IGNORED') {
    await OptimizationActivity.updateMany(
      { activityType: 'INDEX_CREATED', longQueryId: activity._id },
      { $set: { longQueryId: null, longQueryLink: null } }
    );
  }

  return sendSuccess(res, {
    // The board's own word for the column, not the stored constant lowercased
    // — otherwise the toast says "applied" about a move the button called Done.
    message: `Moved to ${dashboardService.STATUS_LABELS[next] || next}`,
    data: dashboardService.toRow(activity),
  });
});

/**
 * DELETE /api/dashboard/dba/optimizations/:id
 *
 * Remove a row from the board.
 *
 * Only the hand-entered kinds can go. A long query and an API optimisation are
 * typed by a person, so a mistyped URL or a duplicate is a mistake to correct,
 * and refusing to let it be corrected only leaves the board wrong.
 *
 * Index creates and drops are refused. Those are not entries anyone made — the
 * server wrote them at the moment an index really changed, and they are the
 * dashboard's record that the change happened. Deleting one would quietly
 * remove the evidence of work the database actually did, leaving a total that
 * nothing accounts for. The audit trail keeps its own copy either way, which is
 * what makes this a loss of the summary rather than of the fact.
 */
const DELETABLE = new Set(['LONG_QUERY', 'API_OPTIMIZATION']);

const deleteOptimization = asyncHandler(async (req, res) => {
  const activity = await OptimizationActivity.findById(req.params.id);
  if (!activity) throw ApiError.notFound('That optimisation activity does not exist');

  // Index creates and drops may be removed too, on request from the All
  // activities list. Only the dashboard row goes: the real index is untouched
  // and the audit trail keeps its own copy of the change.
  const isIndexRow = !DELETABLE.has(activity.activityType);

  const removed = dashboardService.toRow(activity);
  await OptimizationActivity.deleteOne({ _id: activity._id });
  // Its indexes still exist; without their task they count as work of their own.
  if (activity.activityType === 'LONG_QUERY') {
    await OptimizationActivity.updateMany({ longQueryId: activity._id }, { $set: { longQueryId: null, longQueryLink: null } });
  }

  return sendSuccess(res, {
    message: isIndexRow
      ? `Removed "${removed.target || removed.indexName || 'activity'}" from the dashboard — the index itself was not changed`
      : `Removed "${removed.target}" from the board`,
    data: { _id: removed._id, target: removed.target },
  });
});

/**
 * POST /api/dashboard/dba/optimizations/:id/indexes
 *
 * Link created indexes to a long query without resolving it again.
 *
 * For queries closed before linking existed, or closed without naming every
 * index the fix took. Re-resolving would overwrite the recorded "after"
 * measurement, so this touches nothing but the index rows' `longQueryId`.
 */
const linkIndexes = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const activity = await OptimizationActivity.findById(req.params.id).select('activityType');
  if (!activity) throw ApiError.notFound('That optimisation activity does not exist');
  if (activity.activityType !== 'LONG_QUERY') {
    throw ApiError.badRequest('Indexes can only be linked to a long query');
  }

  // The ticked list is the whole answer: anything unticked is released.
  const indexCount = await optimizationService.setLinkedIndexes(
    activity._id,
    body.indexActivityIds || [],
    { move: body.move === true }
  );

  return sendSuccess(res, {
    message: `${indexCount} ${indexCount === 1 ? 'index' : 'indexes'} linked`,
    data: { _id: String(activity._id), indexCount },
  });
});

/**
 * GET /api/dashboard/dba/optimizations/:id/index-candidates
 *
 * The indexes that could be linked to a long query, suggested ones first.
 */
const indexCandidates = asyncHandler(async (req, res) => {
  const activity = await OptimizationActivity.findById(req.params.id).lean();
  if (!activity) throw ApiError.notFound('That optimisation activity does not exist');
  if (activity.activityType !== 'LONG_QUERY') {
    throw ApiError.badRequest('Indexes can only be linked to a long query');
  }
  const data = await dashboardService.getIndexCandidates(activity);
  return sendSuccess(res, { message: `${data.length} candidate indexes`, data });
});

/* ---------- approving a suggested index for the nightly bot ---------- */

function requireAdmin(req) {
  if (!req.user?.isAdmin) throw new ApiError(403, 'Only an administrator can approve an index for the nightly bot');
}

/** A createIndex key spec the bot may build: plain ascending/descending fields only. */
function checkKeys(keys) {
  if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) {
    throw ApiError.badRequest('keys must be an object such as { "SubscriberID": 1, "billDate": -1 }');
  }
  const out = {};
  for (const [field, dir] of Object.entries(keys)) {
    const f = String(field).trim();
    if (!f || f.startsWith('$')) throw ApiError.badRequest(`"${field}" is not a field name`);
    const d = Number(dir);
    if (d !== 1 && d !== -1) throw ApiError.badRequest(`"${f}" must be 1 or -1 — the bot builds plain indexes only`);
    out[f] = d;
  }
  return out;
}

/** The same name the "Create index" button gives a suggestion. */
function indexNameFor(name, keys) {
  let n = String(name || Object.entries(keys).map(([f, d]) => `${f}_${d}`).join('_'))
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 120);
  if (n.length < 3) n = `${n}_idx`;
  return n;
}

/**
 * POST /api/dashboard/dba/long-queries/index-approvals            (admin only)
 *
 * "Build this suggested index tonight." Body, one of:
 *   { longQueryId }   a recorded long query — its saved suggestion is used
 *   { op }            an operation document, analysed as /analyze does
 *   { database, collection, keys }
 * plus, with any of them: { keys?, indexName?, reason? } to override.
 * Nothing is built here: the nightly bot re-checks and builds it.
 */
const approveIndexCreate = asyncHandler(async (req, res) => {
  requireAdmin(req);
  const b = req.body || {};
  let database = b.database;
  let collection = b.collection;
  let rec = null;
  let clusterKey = activeCluster()?.key || '';
  let longQueryId = null;
  let source = '';

  if (b.longQueryId) {
    if (!/^[a-f0-9]{24}$/i.test(String(b.longQueryId))) throw ApiError.badRequest('longQueryId is not a valid id');
    const activity = await OptimizationActivity.findById(b.longQueryId).lean();
    if (!activity || activity.activityType !== 'LONG_QUERY') throw ApiError.notFound('No such long query');
    rec = activity.subjectDetail?.recommendedIndex || null;
    database = activity.databaseName;
    collection = activity.collectionName;
    clusterKey = activity.cluster || clusterKey;
    longQueryId = activity._id;
    source = `long query on ${database}.${collection}`;
  } else if (b.op) {
    const analysis = longQueryService.analyze(b.op);
    rec = analysis.recommendedIndex;
    database = analysis.databaseName;
    collection = analysis.collectionName;
    source = `long query on ${analysis.namespace}`;
  }

  const keys = checkKeys(b.keys || rec?.keys);
  database = String(database || '').trim();
  collection = String(collection || '').trim();
  if (!database || !collection) throw ApiError.badRequest('The database and collection of the index are required');
  const cluster = clusters.getCluster(clusterKey);
  if (!cluster) throw ApiError.badRequest(`Cluster "${clusterKey}" is not configured`);
  const indexName = indexNameFor(b.indexName || rec?.name, keys);

  const filter = { cluster: cluster.key, database, collectionName: collection, indexName };
  const previous = await IndexCreateApproval.findOne(filter).lean();
  const doc = await IndexCreateApproval.findOneAndUpdate(
    filter,
    {
      $set: {
        clusterLabel: cluster.label,
        keys,
        longQueryId,
        source,
        reason: String(b.reason || '').trim().slice(0, 500),
        approvedBy: { userId: String(req.user.userId), userName: req.user.userName },
        approvedAt: new Date(),
      },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  ).lean();

  await auditService.record({
    action: 'APPROVE',
    index: { _id: null, indexName },
    user: req.user,
    previousValues: previous,
    newValues: { cluster: cluster.key, database, collectionName: collection, indexName, keys },
    details: `Index "${indexName}" ${JSON.stringify(keys)} on ${cluster.label} ${database}.${collection} was approved for the nightly bot to create`,
    req,
  });
  // The dashboard's pending-approvals figure — let it move now.
  require('../services/insightsService')._cache.clear();

  return sendSuccess(res, {
    statusCode: previous ? 200 : 201,
    message: `"${indexName}" will be built by the nightly bot`,
    data: require('../services/autoDropService').createRow(doc),
  });
});

/** DELETE /api/dashboard/dba/long-queries/index-approvals/:id   (admin only) — take it back. */
const revokeIndexCreate = asyncHandler(async (req, res) => {
  requireAdmin(req);
  if (!/^[a-f0-9]{24}$/i.test(String(req.params.id || ''))) throw ApiError.badRequest('A valid approval id is required');
  const previous = await IndexCreateApproval.findByIdAndDelete(req.params.id).lean();
  if (!previous) throw new ApiError(404, 'No such approval — it may already have been built or revoked');
  await auditService.record({
    action: 'REVOKE',
    index: { _id: null, indexName: previous.indexName },
    user: req.user,
    previousValues: previous,
    newValues: null,
    details: `Approval to create index "${previous.indexName}" on ${previous.clusterLabel || previous.cluster} ${previous.database}.${previous.collectionName} was revoked`,
    req,
  });
  require('../services/insightsService')._cache.clear();
  return sendSuccess(res, { message: `Approval for "${previous.indexName}" revoked`, data: { _id: previous._id } });
});

/**
 * POST /api/dashboard/dba/long-queries/:id/create-index   { keys?, indexName? }
 *
 * "Create" on a long query's View: build its suggested index now, on the
 * cluster the query was recorded on — not the one the session happens to be
 * in, which on the all-clusters board may be another server entirely. Goes
 * through the same create as the Manual Index form (register entry, audit,
 * dashboard record), linked to this query so the card counts it as its fix.
 * Another cluster than the session's is for an administrator only.
 */
const createIndexForLongQuery = asyncHandler(async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[a-f0-9]{24}$/i.test(id)) throw ApiError.badRequest('Not a valid id');
  const activity = await OptimizationActivity.findById(id).lean();
  if (!activity || activity.activityType !== 'LONG_QUERY') throw ApiError.notFound('No such long query');

  const rec = activity.subjectDetail?.recommendedIndex || null;
  const keys = checkKeys((req.body && req.body.keys) || rec?.keys);
  if (!activity.databaseName || !activity.collectionName) {
    throw ApiError.badRequest('This long query does not name its database and collection');
  }
  const cluster = clusters.getCluster(activity.cluster);
  if (!cluster) throw ApiError.badRequest(`Cluster "${activity.cluster || '(none)'}" is not configured`);
  const sessionCluster = activeCluster()?.key || '';
  if (cluster.key !== sessionCluster && !req.user?.isAdmin) {
    throw ApiError.forbidden(
      `This query is on ${cluster.label}. Switch to ${cluster.label} to create the index, or ask an administrator.`
    );
  }

  const keyList = Object.entries(keys).map(([field, direction]) => ({ field, direction: String(direction) }));
  const body = {
    indexName: indexNameFor((req.body && req.body.indexName) || rec?.name, keys),
    description: `Suggested by long-query analysis of ${activity.databaseName}.${activity.collectionName}`.slice(0, 500),
    databaseName: activity.databaseName,
    collectionName: activity.collectionName,
    keys: keyList,
    indexType: keyList.length > 1 ? 'COMPOUND' : 'SINGLE',
    status: 'ACTIVE',
    options: { unique: false, sparse: false },
    longQueryId: String(activity._id),
  };

  const { createAndApply } = require('./manualIndexController');
  const { index, applied } = await runWithCluster(cluster.key, async () => {
    // A cluster that is not connected would silently run on another server.
    if (activeCluster()?.key !== cluster.key) throw new ApiError(503, `${cluster.label} is not connected`);
    return createAndApply({ body, user: req.user, req });
  });

  return sendSuccess(res, {
    statusCode: 201,
    message: applied
      ? `Index "${index.indexName}" created on ${cluster.label} ${activity.databaseName}.${activity.collectionName}`
      : `Index "${index.indexName}" registered on ${cluster.label} (not applied)`,
    data: { index, cluster: { key: cluster.key, label: cluster.label }, longQueryId: String(activity._id) },
  });
});

module.exports = {
  createIndexForLongQuery,
  approveIndexCreate,
  revokeIndexCreate,
  linkIndexes,
  indexCandidates,
  deleteOptimization,
  getOptimization,
  longQueryStats,
  setStatus,
  analyzeLongQuery,
  recordLongQuery,
  recordApiOptimization,
  resolveLongQuery,
};
