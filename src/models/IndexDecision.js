'use strict';

const mongoose = require('mongoose');
const { defineModel } = require('./registry');

/**
 * A reviewer's decision on one index the Index Health report flagged as unused
 * or redundant.
 *
 *   APPROVED  agreed it should be dropped. Nothing is dropped here — the drop
 *             still goes through Review drop, where it is confirmed and audited.
 *   IGNORED   kept on purpose (a seasonal report, a failover path…), so the
 *             report stops listing it.
 *
 * Central, like the audit trail: one collection for the deployment, keyed by
 * cluster, so a decision holds whichever cluster the reviewer's session is on.
 *
 * `keys` is the index definition the decision was made about. If the index is
 * later dropped and recreated under the same name with different keys, the
 * decision no longer matches and stops applying — it was about another index.
 */
const DECISIONS = ['APPROVED', 'IGNORED'];
const KINDS = ['unused', 'redundant'];

const indexDecisionSchema = new mongoose.Schema(
  {
    cluster: { type: String, required: true, trim: true },
    clusterLabel: { type: String, trim: true, default: '' },
    database: { type: String, required: true, trim: true },
    collectionName: { type: String, required: true, trim: true },
    indexName: { type: String, required: true, trim: true },
    keys: { type: mongoose.Schema.Types.Mixed, default: null },
    // Which list it was decided from — kept for the record, not part of identity.
    kind: { type: String, enum: KINDS, required: true },
    // Redundant only: the indexes that made it redundant when it was decided,
    // as [{ indexName, keys, reason: 'duplicate' | 'prefix' }].
    coveredBy: { type: [mongoose.Schema.Types.Mixed], default: [] },
    decision: { type: String, enum: DECISIONS, required: true },
    reason: { type: String, trim: true, maxlength: 500, default: '' },
    // The index's size when the decision was made, as the report saw it.
    sizeBytes: { type: Number, default: null },
    decidedBy: {
      userId: { type: String, required: true },
      userName: { type: String, required: true },
    },
    decidedAt: { type: Date, required: true, default: Date.now },
  },
  { versionKey: false, timestamps: false }
);

indexDecisionSchema.index({ cluster: 1, database: 1, collectionName: 1, indexName: 1 }, { unique: true });

module.exports = defineModel('IndexDecision', indexDecisionSchema, 'indexdecisions', { central: true });
module.exports.DECISIONS = DECISIONS;
module.exports.KINDS = KINDS;
