'use strict';

const express = require('express');
const controller = require('../controllers/dashboardController');
const longQuery = require('../controllers/longQueryController');

const router = express.Router();

/**
 * The DBA Optimization Dashboard, mounted at /api/dashboard/dba.
 *
 * Read-only apart from one write. Every read takes `?from=` and `?to=` as ISO
 * instants (either may be omitted — "all time" has neither) and `?cluster=`,
 * which defaults to every cluster.
 *
 * The `/dba` segment is the contract the frontend already calls. Serving these
 * paths is what stops it falling back to its generated sample dataset.
 */
router.get('/summary', controller.getSummary);
router.get('/range-counts', controller.getRangeCounts);
router.get('/cluster-counts', controller.getClusterCounts);
router.get('/filters/options', controller.getFilterOptions);
// Read-only: grouped system.profile entries across the clusters in scope.
router.get('/slow-queries', controller.getSlowQueries);
// Read-only: the COLLSCAN share of those slow queries, for the dashboard card.
router.get('/collscan-stats', controller.getCollscanStats);
// Read-only: the dashboard's slow / COLLSCAN / unused-index / recommendation row.
// Cheap by design — the server log plus cached index-health scans, cached 60 s.
router.get('/insights', controller.getInsights);
// Read-only: every slow query shape in the server log, top ones by total time.
router.get('/slow-log', controller.getSlowLog);
// Read-only: every operation in the last N hours (default 12), from serverStatus
// counters sampled every few minutes by services/opCounterService.
router.get('/executed', controller.getExecuted);
// Read-only: the same readings as a time series for the dashboard's trend charts.
router.get('/trends', controller.getTrends);
// Read-only: indexes approved for the nightly bot (drop or create), still waiting.
router.get('/pending-approvals', controller.getPendingApprovals);
// Each database's profiler level, and (admin, audited) turning it on or off.
router.get('/profiler/status', controller.getProfilerStatus);
router.post('/profiler/level', controller.setProfilerLevel);
// Read-only: unused and redundant indexes and heavy collections on one cluster.
router.get('/index-health', controller.getIndexHealth);
// Approve (for a later drop) or Ignore one flagged index, and take that back.
// Records a decision and an audit entry; drops nothing.
router.post('/index-health/decisions', controller.setIndexDecision);
router.delete('/index-health/decisions/:id', controller.clearIndexDecision);
// The nightly bot that drops approved indexes: its status, and a manual run —
// a dry run unless { dryRun: false } is sent.
router.get('/index-health/auto-drop', controller.getAutoDrop);
router.post('/index-health/auto-drop/run', controller.runAutoDrop);

// The table, the drill-down a KPI card opens (?activityType=), and the write
// that records the optimisations the server cannot observe for itself — query
// rewrites and API work. See the controller for why index changes are rejected.
router.route('/activities').get(controller.getActivities).post(controller.createActivity);

// Long queries: diagnose one, put it on the board, close it once it is fixed.
// `analyze` writes nothing, so it can be run against anything without leaving
// a trail of half-finished work. Declared before /:id so neither swallows it.
router.get('/long-queries/stats', longQuery.longQueryStats);
// Auto-track: the collector that puts slow COLLSCAN queries on the board by
// itself every few minutes. Its status, and a run on demand (admin).
router.get('/long-queries/auto-track', controller.getAutoTrack);
router.post('/long-queries/auto-track/run', controller.runAutoTrack);
router.post('/long-queries/analyze', longQuery.analyzeLongQuery);
// A suggested index approved for the nightly bot to build, and taking it back.
// Before /long-queries/:id routes so "index-approvals" is never read as an id.
router.post('/long-queries/index-approvals', longQuery.approveIndexCreate);
router.delete('/long-queries/index-approvals/:id', longQuery.revokeIndexCreate);
router.post('/long-queries/:id/resolve', longQuery.resolveLongQuery);
// "Create" on a long query's View: its suggested index, built now, on the
// query's own cluster, and linked to it.
router.post('/long-queries/:id/create-index', longQuery.createIndexForLongQuery);
router.post('/long-queries', longQuery.recordLongQuery);

// API optimisations: the same board, measured from outside the database. There
// is no operation document to analyse — an API call is timed by the caller, not
// described by MongoDB — so this records the route and its cost directly.
router.post('/api-optimizations', longQuery.recordApiOptimization);

// Closing is the same question whichever kind of work was done, so both kinds
// resolve through one path. The /long-queries spelling stays because it is
// already in use; neither is a different operation.
router.post('/optimizations/:id/resolve', longQuery.resolveLongQuery);

// One row in full, for the list's View button. Both spellings reach the same
// handler for the same reason resolve does: the question is the same whichever
// kind of work the row records.
router.get('/long-queries/:id', longQuery.getOptimization);
router.get('/api-optimizations/:id', longQuery.getOptimization);
router.get('/optimizations/:id', longQuery.getOptimization);

// Where the work has got to, as opposed to what it bought. No measurement is
// involved, so this is not the same operation as resolving.
router.post('/optimizations/:id/status', longQuery.setStatus);
// Link the indexes that fixed a long query, without re-resolving it.
router.post('/optimizations/:id/indexes', longQuery.linkIndexes);
router.get('/optimizations/:id/index-candidates', longQuery.indexCandidates);

// Correcting the board. Only the hand-entered kinds can be removed — see the
// controller for why an index row cannot.
router.delete('/optimizations/:id', longQuery.deleteOptimization);

module.exports = router;
