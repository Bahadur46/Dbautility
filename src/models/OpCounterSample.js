'use strict';

const mongoose = require('mongoose');
const { defineModel } = require('./registry');

/**
 * One reading of a cluster's cumulative serverStatus counters.
 *
 * serverStatus only reports totals since the process started, so "queries in
 * the last 12 hours" is the difference between two readings 12 hours apart.
 * The sampler (services/opCounterService) stores one every few minutes; rows
 * expire after a few days on their own (TTL index), so the collection stays
 * small whatever the number of clusters.
 *
 * Central, like the sign-in history: one collection for the deployment, each
 * row stamped with its cluster. Nothing is written to a customer's server.
 */
const counters = {
  query: { type: Number, default: null },
  insert: { type: Number, default: null },
  update: { type: Number, default: null },
  delete: { type: Number, default: null },
  getmore: { type: Number, default: null },
  command: { type: Number, default: null },
};

const opCounterSampleSchema = new mongoose.Schema(
  {
    cluster: { type: String, required: true, trim: true },
    at: { type: Date, required: true },
    // Seconds since mongod started. Going down between two rows means a
    // restart, and every counter began again from zero.
    uptime: { type: Number, default: null },
    host: { type: String, default: '' },
    // MongoDB version as serverStatus reports it ("8.0.4"). A change between two
    // readings is a version upgrade (opCounterService.upgradeOf).
    version: { type: String, default: null },
    opcounters: counters,
    // metrics.document: documents written and returned (rows, not statements).
    documents: {
      inserted: { type: Number, default: null },
      updated: { type: Number, default: null },
      deleted: { type: Number, default: null },
      returned: { type: Number, default: null },
    },
    // metrics.queryExecutor: index keys and documents examined to answer reads.
    scanned: {
      keys: { type: Number, default: null },
      documents: { type: Number, default: null },
      collectionScans: { type: Number, default: null },
    },
    // opLatencies: cumulative microseconds and operation counts. The difference
    // between two readings gives the average latency in that interval.
    latency: {
      readsMicros: { type: Number, default: null },
      readsOps: { type: Number, default: null },
      writesMicros: { type: Number, default: null },
      writesOps: { type: Number, default: null },
    },
    // Levels as read, not counters: open connections and WiredTiger cache fill.
    connections: {
      current: { type: Number, default: null },
      available: { type: Number, default: null },
    },
    cache: {
      usedBytes: { type: Number, default: null },
      maxBytes: { type: Number, default: null },
      dirtyBytes: { type: Number, default: null },
    },
    // The primary's own election (replSetGetStatus.electionCandidateMetrics):
    // when it began and when majority writes were possible again. A new `term`
    // between two readings is a primary change; writableAt − at is how long
    // writes were down for it. Null on a standalone or without the role.
    election: {
      term: { type: Number, default: null },
      reason: { type: String, default: null },
      at: { type: Date, default: null },
      writableAt: { type: Date, default: null },
      timeoutMs: { type: Number, default: null },
    },
  },
  { timestamps: false, versionKey: false, collection: 'OpCounterSamples' }
);

opCounterSampleSchema.index({ cluster: 1, at: 1 });
// Three days: the dashboard reads 12 hours; the rest is slack for a longer view.
opCounterSampleSchema.index({ at: 1 }, { expireAfterSeconds: 3 * 24 * 60 * 60 });

module.exports = defineModel('OpCounterSample', opCounterSampleSchema, 'OpCounterSamples', {
  central: true,
});
