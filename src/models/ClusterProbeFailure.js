'use strict';

const mongoose = require('mongoose');
const { defineModel } = require('./registry');

/**
 * A sampler run that could not reach a cluster (timeout, network, no primary).
 *
 * The 5-minute sampler (services/opCounterService) stores an OpCounterSample
 * when a cluster answers and one of these when it does not, so a gap in the
 * readings can be told apart from the API simply not running: from the first
 * failure to the next good reading, the cluster was down. Used for the actual
 * downtime of an upgrade or downgrade. Not written when the API has no
 * connection to the cluster at all, or is refused for a missing role.
 */
const clusterProbeFailureSchema = new mongoose.Schema(
  {
    cluster: { type: String, required: true, trim: true },
    at: { type: Date, required: true },
    error: { type: String, default: '' },
  },
  { timestamps: false, versionKey: false, collection: 'ClusterProbeFailures' }
);

clusterProbeFailureSchema.index({ cluster: 1, at: 1 });
// Same life as the readings they sit between.
clusterProbeFailureSchema.index({ at: 1 }, { expireAfterSeconds: 3 * 24 * 60 * 60 });

module.exports = defineModel('ClusterProbeFailure', clusterProbeFailureSchema, 'ClusterProbeFailures', {
  central: true,
});
