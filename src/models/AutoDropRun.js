'use strict';

const mongoose = require('mongoose');
const { defineModel } = require('./registry');

/**
 * One run of the nightly auto-drop bot, and what it did to each approved index.
 *
 * `runKey` is unique, and a scheduled run inserts its key BEFORE doing anything:
 * with several server instances each ticking at 01:00, only the one whose
 * insert succeeds drops — the rest see the duplicate key and stand down.
 *
 * Central, like the audit trail: one bot for the deployment, every cluster in it.
 */
const resultSchema = new mongoose.Schema(
  {
    // drop | create — what the bot was asked to do with this index.
    action: { type: String, default: 'drop' },
    cluster: String,
    database: String,
    collectionName: String,
    indexName: String,
    kind: String,
    // dropped | created | skipped | failed | would-drop | would-create (dry run)
    outcome: String,
    reason: { type: String, default: '' },
    approvedBy: { type: String, default: '' },
    approvedAt: { type: Date, default: null },
    sizeBytes: { type: Number, default: null },
  },
  { _id: false }
);

const autoDropRunSchema = new mongoose.Schema(
  {
    runKey: { type: String, required: true, unique: true, trim: true },
    trigger: { type: String, enum: ['schedule', 'manual'], required: true },
    dryRun: { type: Boolean, default: false },
    startedBy: { type: String, default: '' },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    status: { type: String, enum: ['running', 'finished', 'failed'], default: 'running' },
    error: { type: String, default: '' },
    counts: {
      approved: { type: Number, default: 0 },
      dropped: { type: Number, default: 0 },
      createApproved: { type: Number, default: 0 },
      created: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
    },
    results: { type: [resultSchema], default: [] },
  },
  { versionKey: false, timestamps: false }
);

autoDropRunSchema.index({ startedAt: -1 });

module.exports = defineModel('AutoDropRun', autoDropRunSchema, 'autodropruns', { central: true });
