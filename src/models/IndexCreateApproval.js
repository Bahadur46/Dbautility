'use strict';

const mongoose = require('mongoose');
const { defineModel } = require('./registry');

/**
 * An index someone approved for the nightly bot to CREATE — the create-side
 * twin of an APPROVED IndexDecision.
 *
 * It comes from a long query's suggested index: approving it records "build
 * this tonight" instead of building it now, on a busy server, in the middle of
 * the day. The bot re-checks it before building (the collection is still
 * there; no index already has this name or these keys) and deletes the
 * approval once the index exists. The audit trail and the run report keep the
 * history.
 *
 * Central, like IndexDecision: one bot for the deployment, keyed by cluster.
 */
const indexCreateApprovalSchema = new mongoose.Schema(
  {
    cluster: { type: String, required: true, trim: true },
    clusterLabel: { type: String, trim: true, default: '' },
    database: { type: String, required: true, trim: true },
    collectionName: { type: String, required: true, trim: true },
    indexName: { type: String, required: true, trim: true },
    // The createIndex() key spec, in order: { field: 1 | -1, ... }.
    keys: { type: mongoose.Schema.Types.Mixed, required: true },
    // The long query the index is meant to fix, when it came from a recorded one.
    longQueryId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // What the suggestion was made from, for the reader of the waiting list.
    source: { type: String, trim: true, maxlength: 500, default: '' },
    reason: { type: String, trim: true, maxlength: 500, default: '' },
    approvedBy: {
      userId: { type: String, required: true },
      userName: { type: String, required: true },
    },
    approvedAt: { type: Date, required: true, default: Date.now },
  },
  { versionKey: false, timestamps: false }
);

indexCreateApprovalSchema.index({ cluster: 1, database: 1, collectionName: 1, indexName: 1 }, { unique: true });

module.exports = defineModel('IndexCreateApproval', indexCreateApprovalSchema, 'indexcreateapprovals', {
  central: true,
});
