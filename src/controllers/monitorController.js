'use strict';

const monitorService = require('../services/monitorService');
const slowQueryService = require('../services/slowQueryService');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/apiResponse');

/**
 * GET /api/monitor/live
 *
 * One reading of the cluster the session is pinned to: CPU and memory,
 * connections, operations per second, query latency and network throughput.
 *
 * Read-only, and the cluster is whichever one the session already chose — a
 * monitor that could be pointed anywhere would be a second way to reach a
 * cluster the session was never moved to.
 *
 * `?force=1` skips the short server-side floor between real reads. It is for
 * the page's own Refresh button, where somebody is waiting and a cached
 * snapshot would look like a dead button.
 */
const live = asyncHandler(async (req, res) => {
  const data = await monitorService.getLive({
    force: req.query.force === '1' || req.query.force === 'true',
  });

  return sendSuccess(res, {
    message: data.rates
      ? `Live reading of ${data.server.host || 'the server'}`
      : data.sample.baseline,
    data,
  });
});

/**
 * GET /api/monitor/slow-ops
 *
 * What is slow on the cluster in session right now: the operations currently
 * running past `minMs`, and the slow-query lines the server has logged
 * recently. Read-only — it reads $currentOp and the log buffer, and never
 * turns the profiler on.
 *
 * Either source can be refused by a deployment that has not granted the role
 * for it. That is reported in `sources` and the other list is still returned,
 * because half this page is worth more than an error page.
 */
const slowOps = asyncHandler(async (req, res) => {
  const result = await slowQueryService.getSlowOps({
    minMs: req.query.minMs,
    limit: req.query.limit,
  });

  const { running, recent } = result.data;
  // Written directly rather than through sendSuccess: the page needs `sources`
  // beside the data to say which half of it, if either, could not be read.
  return res.status(200).json({
    success: true,
    message: `${running.length} running and ${recent.length} recent operations over ${result.meta.minMs} ms`,
    data: result.data,
    meta: result.meta,
    sources: result.sources,
  });
});

module.exports = { live, slowOps };
