'use strict';

const mongoose = require('mongoose');
const { defineModel } = require('./registry');

/**
 * The last finished Index Health scan of each cluster, kept so a server restart
 * — or a request landing on another instance — can answer at once instead of
 * starting a scan that takes minutes on a large cluster.
 *
 * A cluster's scan runs to thousands of collections, past what one document can
 * hold, so it is stored as a header plus numbered chunks. Chunks carry EJSON
 * text rather than documents: index definitions contain dotted field names and
 * `$` operators (partialFilterExpression) that cannot be stored as keys.
 *
 * A new scan's chunks are written first, then the header is pointed at them,
 * then the old chunks are removed — so a reader never sees half of one scan.
 */
const indexHealthScanSchema = new mongoose.Schema(
  {
    cluster: { type: String, required: true, trim: true, unique: true },
    scanId: { type: String, required: true },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, required: true },
    chunks: { type: Number, required: true },
    // EJSON text: sources, uptime and the Manual Index lookup, all small.
    meta: { type: String, required: true },
  },
  { versionKey: false, timestamps: false }
);

const indexHealthScanChunkSchema = new mongoose.Schema(
  {
    cluster: { type: String, required: true, trim: true },
    scanId: { type: String, required: true },
    seq: { type: Number, required: true },
    // EJSON text of an array of collections.
    collections: { type: String, required: true },
  },
  { versionKey: false, timestamps: false }
);
indexHealthScanChunkSchema.index({ cluster: 1, scanId: 1, seq: 1 }, { unique: true });

const IndexHealthScan = defineModel('IndexHealthScan', indexHealthScanSchema, 'indexhealthscans', { central: true });
const IndexHealthScanChunk = defineModel(
  'IndexHealthScanChunk',
  indexHealthScanChunkSchema,
  'indexhealthscanchunks',
  { central: true }
);

module.exports = { IndexHealthScan, IndexHealthScanChunk };
