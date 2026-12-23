'use strict';

const clusters = require('../config/clusters');
const { runWithCluster, activeDataConnection } = require('../config/clusterConnections');
const indexService = require('./indexService');
const ManualIndex = require('../models/ManualIndex');
const crypto = require('crypto');
const { EJSON } = require('mongodb').BSON;
const IndexDecision = require('../models/IndexDecision');
const { IndexHealthScan, IndexHealthScanChunk } = require('../models/IndexHealthScan');
const auditService = require('./auditService');
const ApiError = require('../utils/ApiError');

/**
 * Index health for one cluster: indexes nothing uses, indexes another index
 * already covers, and the collections carrying the most weight.
 *
 * Read-only — listCollections, $indexStats and $collStats. Nothing is dropped.
 *
 * A cluster holds hundreds of collections, and reading every one takes minutes
 * on a real cluster (Kamdhenu: ~960 collections). That is far past what a page
 * request can wait for, so the scan runs in the background and its raw result
 * is cached per cluster. A request answers from the cache straight away —
 * filters and search are applied to it, not re-read — and says through `scan`
 * whether a scan is still running so the page can poll.
 *
 * Two limits on what "unused" can mean, surfaced rather than hidden:
 *   - $indexStats counts on the node that answered, since that node last
 *     started. A restart resets it: `restartedAt` says how long it has watched,
 *     and an index is only called unused once its counter is `minDays` old.
 *   - An index idle on that node may still serve reads on another member.
 */

const DEFAULT_MIN_DAYS = 7;
// Gentle on the customer's server: at most DB × COLLECTION aggregations at once.
// Both are metadata reads ($indexStats, $collStats), so 48 at once is still light.
const DB_CONCURRENCY = 6;
const COLLECTION_CONCURRENCY = 8;
const PER_CALL_TIMEOUT_MS = 15000;
const PER_DB_TIMEOUT_MS = 180000;
const MAX_COLLECTIONS_PER_DB = 500;
const TOP_COLLECTIONS = 200;
// A scan is served for this long before a background refresh is started.
// Indexes change slowly; Rescan forces a new one whenever it matters.
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// How long a request waits for a scan it started before answering "running" —
// long enough for the catalog phase on most clusters, short enough not to stall.
const FIRST_WAIT_MS = 3000;
const CATALOG_TIMEOUT_MS = 30000;
// Characters of EJSON per stored chunk — well under the 16 MB document limit.
const CHUNK_CHARS = 4 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await worker(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const keysOf = (spec) => Object.entries(spec || {}).map(([field, direction]) => ({ field, direction }));
const sameJson = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);

/** An index a suggestion must never touch: dropping it changes behaviour, not just speed. */
function isProtected(index) {
  return Boolean(index.unique) || (index.expireAfterSeconds !== undefined && index.expireAfterSeconds !== null);
}

/**
 * Redundant indexes on one collection.
 *
 *   duplicate  identical keys and options under another name. Of the pair, the
 *              one used less (then the later name) is reported.
 *   prefix     its keys are a leading prefix, same directions, of another index
 *              with the same collation, and neither side is partial; it is not
 *              unique, sparse or TTL itself. The longer index answers every
 *              query the shorter one does.
 *
 * Only plain ascending/descending keys are compared: a text, hashed or geo key
 * is not interchangeable with anything else.
 */
function findRedundant(indexes, opsByName) {
  const plain = indexes.filter(
    (i) => i.name !== '_id_' && Object.values(i.key || {}).every((d) => d === 1 || d === -1)
  );
  const out = new Map();
  for (const a of plain) {
    // Every index that makes `a` unnecessary, not just the first one found —
    // the approval and the auto-drop list name all of them.
    const covers = [];
    for (const b of plain) {
      if (a === b) continue;
      const ak = keysOf(a.key);
      const bk = keysOf(b.key);
      const sameOptions =
        sameJson(a.collation, b.collation) &&
        sameJson(a.partialFilterExpression, b.partialFilterExpression) &&
        Boolean(a.sparse) === Boolean(b.sparse) &&
        Boolean(a.unique) === Boolean(b.unique) &&
        (a.expireAfterSeconds ?? null) === (b.expireAfterSeconds ?? null);

      if (ak.length === bk.length && sameJson(ak, bk) && sameOptions) {
        const aOps = opsByName.get(a.name) || 0;
        const bOps = opsByName.get(b.name) || 0;
        // Report only one of the two, and never the one carrying the traffic.
        if (aOps < bOps || (aOps === bOps && a.name > b.name)) {
          covers.push({ index: b, reason: 'duplicate' });
        }
        continue;
      }

      const isPrefix =
        ak.length < bk.length && ak.every((k, i) => k.field === bk[i].field && k.direction === bk[i].direction);
      if (
        isPrefix &&
        !isProtected(a) &&
        !a.sparse &&
        !a.partialFilterExpression &&
        !b.partialFilterExpression &&
        sameJson(a.collation, b.collation)
      ) {
        covers.push({ index: b, reason: 'prefix' });
      }
    }
    if (covers.length) {
      // An exact duplicate is the plainest explanation, so it leads.
      covers.sort((x, y) => (x.reason === y.reason ? 0 : x.reason === 'duplicate' ? -1 : 1));
      out.set(a.name, { index: a, coveredBy: covers[0].index, reason: covers[0].reason, coveredByAll: covers });
    }
  }
  return [...out.values()];
}

/**
 * One collection: index definitions and usage in one call ($indexStats carries
 * each index's `spec`), and its size in another.
 */
async function readCollection(db, database, name) {
  const col = db.collection(name);
  const [usage, stats] = await Promise.all([
    col.aggregate([{ $indexStats: {} }], { maxTimeMS: PER_CALL_TIMEOUT_MS }).toArray(),
    col
      .aggregate([{ $collStats: { storageStats: {} } }], { maxTimeMS: PER_CALL_TIMEOUT_MS })
      .toArray()
      .then((rows) => (rows[0] && rows[0].storageStats) || null)
      .catch(() => null),
  ]);
  // Servers too old to include `spec` fall back to listing the indexes.
  const indexes = usage.every((u) => u.spec)
    ? usage.map((u) => u.spec)
    : await col.listIndexes().toArray();
  const slim = stats && {
    count: stats.count,
    size: stats.size,
    storageSize: stats.storageSize,
    avgObjSize: stats.avgObjSize,
    totalIndexSize: stats.totalIndexSize,
    nindexes: stats.nindexes,
    indexSizes: stats.indexSizes,
  };
  return {
    database,
    collection: name,
    indexes,
    usage: usage.map((u) => ({ name: u.name, accesses: u.accesses })),
    stats: slim,
  };
}

/** Every collection of one database. Never throws: the error goes on its source. */
async function readDatabase(client, cluster, database) {
  const source = { cluster: cluster.key, database, ok: false, error: null, capped: false, failedCollections: 0 };
  try {
    const db = client.db(database);
    const listed = await withTimeout(
      db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray(),
      PER_CALL_TIMEOUT_MS,
      `${database} collection list`
    );
    const names = listed.map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();
    source.capped = names.length > MAX_COLLECTIONS_PER_DB;
    const collections = await withTimeout(
      mapLimit(names.slice(0, MAX_COLLECTIONS_PER_DB), COLLECTION_CONCURRENCY, (n) =>
        readCollection(db, database, n).catch((err) => ({ database, collection: n, error: err.message }))
      ),
      PER_DB_TIMEOUT_MS,
      database
    );
    source.failedCollections = collections.filter((c) => c.error).length;
    source.ok = true;
    return { source, collections: collections.filter((c) => !c.error) };
  } catch (err) {
    source.error = err.message;
    return { source, collections: [] };
  }
}

/**
 * Every collection's index definitions in ONE call: $listCatalog on admin
 * (MongoDB 6.0+). That is all redundant indexes need — definitions, not usage —
 * so the report can show them within seconds while the per-collection read of
 * usage and sizes (two calls for every collection) is still running.
 *
 * Not available before 6.0, or without a read role on admin: then `ok` is
 * false with the reason, and the full read is the only source, as before.
 */
async function readCatalog(client, databases) {
  const wanted = new Set(databases.map((d) => d.name));
  try {
    const docs = await withTimeout(
      client.db('admin').aggregate([{ $listCatalog: {} }], { maxTimeMS: CATALOG_TIMEOUT_MS }).toArray(),
      CATALOG_TIMEOUT_MS,
      '$listCatalog'
    );
    const byDb = new Map();
    let sawIndexes = false;
    for (const d of docs) {
      if (!wanted.has(d.db) || d.type !== 'collection' || !d.name || d.name.startsWith('system.')) continue;
      const specs = (d.md?.indexes || []).map((i) => i && i.spec).filter(Boolean);
      if (specs.length) sawIndexes = true;
      if (!byDb.has(d.db)) byDb.set(d.db, []);
      byDb.get(d.db).push({ database: d.db, collection: d.name, indexes: specs, usage: [], stats: null });
    }
    if (docs.length && !sawIndexes) {
      return { ok: false, error: '$listCatalog answered without index definitions', collections: [] };
    }
    // The same per-database cap and order as the full read, so the two agree.
    const collections = [...byDb.values()].flatMap((list) =>
      list.sort((a, b) => a.collection.localeCompare(b.collection)).slice(0, MAX_COLLECTIONS_PER_DB)
    );
    return { ok: true, error: null, collections };
  } catch (err) {
    return { ok: false, error: err.message, collections: [] };
  }
}

/** How long the node has been up, when the user may ask. Null otherwise. */
async function uptimeOf(client) {
  try {
    const status = await withTimeout(
      client.db('admin').command({ serverStatus: 1, repl: 0, metrics: 0, locks: 0, wiredTiger: 0 }),
      PER_CALL_TIMEOUT_MS,
      'serverStatus'
    );
    const seconds = Number(status.uptime);
    return Number.isFinite(seconds)
      ? { uptimeSeconds: seconds, restartedAt: new Date(Date.now() - seconds * 1000).toISOString() }
      : null;
  } catch {
    return null;
  }
}

/** Manual Index records on this cluster, as a lookup by database, collection and name. */
async function manualIndexLookup() {
  try {
    const rows = await ManualIndex.find({})
      .select('_id indexName appliedIndexName databaseName collectionName')
      .lean();
    const map = new Map();
    for (const r of rows) {
      for (const name of [r.appliedIndexName, r.indexName].filter(Boolean)) {
        map.set(`${r.databaseName || ''}|${r.collectionName}|${name}`, String(r._id));
        // A record saved without a database was applied to the default target one.
        if (!r.databaseName) map.set(`*|${r.collectionName}|${name}`, String(r._id));
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

/**
 * Read a whole cluster. The slow part — run once, cached, saved.
 *
 * `onCatalog` receives the definitions-only result as soon as the one-call
 * catalog read is back, so the page can list redundant indexes long before the
 * per-collection read that unused indexes and sizes need has finished.
 */
function scanCluster(cluster, onCatalog) {
  return runWithCluster(cluster.key, async () => {
    const client = activeDataConnection().getClient();
    let databases;
    try {
      databases = await withTimeout(indexService.listDatabases(), PER_CALL_TIMEOUT_MS, `${cluster.label} database list`);
    } catch (err) {
      return {
        collections: [],
        manualIds: new Map(),
        uptime: null,
        sources: [{ cluster: cluster.key, database: null, ok: false, error: err.message, capped: false, failedCollections: 0 }],
        phase: 'full',
        catalog: null,
      };
    }
    const manualIdsRead = manualIndexLookup();
    const catalogRead = readCatalog(client, databases).then(async (cat) => {
      if (cat.ok && onCatalog) {
        onCatalog({
          collections: cat.collections,
          manualIds: await manualIdsRead,
          uptime: null,
          sources: [],
          phase: 'catalog',
          catalog: { ok: true, error: null },
        });
      }
      return cat;
    });
    const [uptime, manualIds, results, catalog] = await Promise.all([
      uptimeOf(client),
      manualIdsRead,
      mapLimit(databases, DB_CONCURRENCY, ({ name }) => readDatabase(client, cluster, name)),
      catalogRead,
    ]);
    return {
      collections: results.flatMap((r) => r.collections),
      manualIds,
      uptime,
      sources: results.map((r) => r.source),
      phase: 'full',
      // Whether the fast phase was possible here, and why not when it was not.
      catalog: { ok: catalog.ok, error: catalog.error },
    };
  });
}

// cluster key -> {
//   result      the last FULL scan, from memory or the store
//   partial     the catalog-phase result of a first scan still running
//   finishedAt, startedAt, running: Promise|null, error
//   catalogReady: Promise resolved when `partial` arrives
// }
const cache = new Map();

const entryOf = (cluster) => {
  if (!cache.has(cluster.key)) cache.set(cluster.key, {});
  return cache.get(cluster.key);
};

/**
 * Save a finished scan to the central database, so a restart or another server
 * instance answers from it at once. Never throws — the scan in memory stands.
 */
async function saveScan(clusterKey, entry) {
  try {
    const { result } = entry;
    // A scan that could read nothing must not replace a good one.
    if (!result.sources.some((x) => x.ok)) return;
    const scanId = crypto.randomUUID();
    const batches = [];
    let batch = [];
    let size = 0;
    for (const c of result.collections) {
      const len = EJSON.stringify(c, { relaxed: false }).length;
      if (batch.length && size + len > CHUNK_CHARS) {
        batches.push(batch);
        batch = [];
        size = 0;
      }
      batch.push(c);
      size += len;
    }
    batches.push(batch);
    await IndexHealthScanChunk.insertMany(
      batches.map((b, seq) => ({ cluster: clusterKey, scanId, seq, collections: EJSON.stringify(b, { relaxed: false }) }))
    );
    await IndexHealthScan.findOneAndUpdate(
      { cluster: clusterKey },
      {
        $set: {
          scanId,
          startedAt: entry.startedAt || null,
          finishedAt: entry.finishedAt,
          chunks: batches.length,
          meta: EJSON.stringify(
            {
              sources: result.sources,
              uptime: result.uptime,
              manualIds: [...result.manualIds],
              catalog: result.catalog || null,
            },
            { relaxed: false }
          ),
        },
      },
      { upsert: true }
    );
    // Only now that the header points at the new chunks are the old ones removed.
    await IndexHealthScanChunk.deleteMany({ cluster: clusterKey, scanId: { $ne: scanId } });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[index-health] Could not save the scan:', err.message);
  }
}

/** The saved scan of one cluster when it is newer than `newerThan`, else null. Never throws. */
async function loadScan(clusterKey, newerThan = null) {
  try {
    const header = await IndexHealthScan.findOne({ cluster: clusterKey }).lean();
    if (!header) return null;
    const finishedAt = new Date(header.finishedAt);
    if (newerThan && finishedAt <= newerThan) return null;
    const chunks = await IndexHealthScanChunk.find({ cluster: clusterKey, scanId: header.scanId }).sort({ seq: 1 }).lean();
    // Chunks from a save that another instance overwrote midway: not a whole scan.
    if (chunks.length !== header.chunks) return null;
    const meta = EJSON.parse(header.meta);
    return {
      result: {
        collections: chunks.flatMap((c) => EJSON.parse(c.collections)),
        manualIds: new Map(meta.manualIds || []),
        uptime: meta.uptime || null,
        sources: meta.sources || [],
        phase: 'full',
        catalog: meta.catalog || null,
      },
      finishedAt,
      startedAt: header.startedAt ? new Date(header.startedAt) : null,
    };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[index-health] Could not load the saved scan:', err.message);
    return null;
  }
}

/**
 * Make sure the cache holds the newest scan there is: the saved one when memory
 * has none — after a restart, or on another instance — and, when memory's copy
 * has gone stale, a newer one another instance may have saved since.
 */
async function ensureLoaded(cluster) {
  const entry = entryOf(cluster);
  const stale = !entry.result || Date.now() - entry.finishedAt > CACHE_TTL_MS;
  if (!stale || entry.running) return entry;
  if (!entry.loading) {
    entry.loading = loadScan(cluster.key, entry.finishedAt || null)
      .then((stored) => {
        if (stored && (!entry.finishedAt || stored.finishedAt > entry.finishedAt)) {
          entry.result = stored.result;
          entry.finishedAt = stored.finishedAt;
          entry.startedAt = stored.startedAt;
          entry.error = null;
        }
      })
      .finally(() => {
        entry.loading = null;
      });
  }
  await entry.loading;
  return entry;
}

function startScan(cluster) {
  const entry = entryOf(cluster);
  if (entry.running) return entry;
  entry.startedAt = new Date();
  entry.partial = null;
  entry.catalogReady = new Promise((resolve) => {
    entry.markCatalogReady = resolve;
  });
  entry.running = scanCluster(cluster, (partial) => {
    // Shown only until a full scan exists: an older full scan says more.
    if (!entry.result) entry.partial = partial;
    entry.markCatalogReady();
  })
    .then(async (result) => {
      entry.result = result;
      entry.finishedAt = new Date();
      entry.error = null;
      entry.partial = null;
      await saveScan(cluster.key, entry);
    })
    .catch((err) => {
      entry.error = err.message;
    })
    .finally(() => {
      entry.running = null;
      entry.markCatalogReady();
    });
  return entry;
}

/** Turn a cached scan into the page's answer, applying this request's filters. */
function buildResponse(cluster, raw, { database, search, minDays }) {
  const ref = { key: cluster.key, label: cluster.label };
  const needle = search && String(search).trim() ? String(search).trim().toLowerCase() : null;
  const matches = (...values) => !needle || values.some((v) => String(v || '').toLowerCase().includes(needle));
  const cutoff = Date.now() - minDays * DAY_MS;
  const manualIdOf = (db, col, name) =>
    raw.manualIds.get(`${db}|${col}|${name}`) || raw.manualIds.get(`*|${col}|${name}`) || null;

  const unused = [];
  const redundant = [];
  const collections = [];
  let protectedCount = 0;
  // Unused so far, but counted for fewer than `minDays` — too young to call.
  let youngCount = 0;
  let totalIndexBytes = 0;

  for (const c of raw.collections) {
    if (database && c.database !== database) continue;
    const sizes = (c.stats && c.stats.indexSizes) || {};
    const usageByName = new Map(c.usage.map((u) => [u.name, u]));
    const opsByName = new Map(c.usage.map((u) => [u.name, Number(u.accesses && u.accesses.ops) || 0]));

    if (c.stats) {
      const indexBytes = Number(c.stats.totalIndexSize) || 0;
      totalIndexBytes += indexBytes;
      if (matches(c.database, c.collection)) {
        const dataBytes = Number(c.stats.size) || 0;
        collections.push({
          cluster: ref,
          database: c.database,
          collection: c.collection,
          count: Number(c.stats.count) || 0,
          sizeBytes: dataBytes,
          storageBytes: Number(c.stats.storageSize) || 0,
          avgObjSize: Number(c.stats.avgObjSize) || 0,
          totalIndexBytes: indexBytes,
          indexCount: Number(c.stats.nindexes) || c.indexes.length,
          indexToDataRatio: dataBytes ? Math.round((indexBytes / dataBytes) * 100) / 100 : null,
          onlyIdIndex: c.indexes.length === 1,
        });
      }
    }

    for (const index of c.indexes) {
      if (index.name === '_id_') continue;
      const stat = usageByName.get(index.name);
      // No usage row means the counter could not be read — not "unused".
      if (!stat || !stat.accesses) continue;
      const ops = Number(stat.accesses.ops) || 0;
      const since = stat.accesses.since ? new Date(stat.accesses.since) : null;
      if (ops !== 0 || !since) continue;
      if (since.getTime() > cutoff) {
        if (!isProtected(index) && matches(c.database, c.collection, index.name)) youngCount += 1;
        continue;
      }
      if (isProtected(index)) {
        protectedCount += 1;
        continue;
      }
      if (!matches(c.database, c.collection, index.name)) continue;
      unused.push({
        cluster: ref,
        database: c.database,
        collection: c.collection,
        indexName: index.name,
        keys: keysOf(index.key),
        sizeBytes: sizes[index.name] ?? null,
        accesses: ops,
        since: since.toISOString(),
        daysTracked: Math.floor((Date.now() - since.getTime()) / DAY_MS),
        manualIndexId: manualIdOf(c.database, c.collection, index.name),
      });
    }

    for (const r of findRedundant(c.indexes, opsByName)) {
      if (!matches(c.database, c.collection, r.index.name, r.coveredBy.name)) continue;
      redundant.push({
        cluster: ref,
        database: c.database,
        collection: c.collection,
        indexName: r.index.name,
        keys: keysOf(r.index.key),
        sizeBytes: sizes[r.index.name] ?? null,
        coveredBy: { indexName: r.coveredBy.name, keys: keysOf(r.coveredBy.key) },
        coveredByAll: r.coveredByAll.map((x) => ({ indexName: x.index.name, keys: keysOf(x.index.key), reason: x.reason })),
        reason: r.reason,
      });
    }
  }

  unused.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
  redundant.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
  collections.sort((a, b) => b.storageBytes - a.storageBytes);
  const sum = (list) => list.reduce((n, i) => n + (i.sizeBytes || 0), 0);

  return {
    data: { unused, redundant, collections: collections.slice(0, TOP_COLLECTIONS) },
    summary: {
      unusedCount: unused.length,
      unusedBytes: sum(unused),
      redundantCount: redundant.length,
      redundantBytes: sum(redundant),
      protectedCount,
      youngCount,
      collections: collections.length,
      totalIndexBytes,
    },
    sources: raw.sources
      .filter((s) => !database || s.database === database || s.database === null)
      .map((s) => ({
        ...s,
        uptimeSeconds: raw.uptime ? raw.uptime.uptimeSeconds : null,
        restartedAt: raw.uptime ? raw.uptime.restartedAt : null,
      })),
  };
}

const EMPTY = {
  data: { unused: [], redundant: [], collections: [] },
  summary: {
    unusedCount: 0,
    unusedBytes: 0,
    redundantCount: 0,
    redundantBytes: 0,
    protectedCount: 0,
    youngCount: 0,
    approvedCount: 0,
    ignoredCount: 0,
    approvedUnusedCount: 0,
    approvedRedundantCount: 0,
    ignoredUnusedCount: 0,
    ignoredRedundantCount: 0,
    approvedUnusedBytes: 0,
    approvedRedundantBytes: 0,
    ignoredUnusedBytes: 0,
    ignoredRedundantBytes: 0,
    collections: 0,
    totalIndexBytes: 0,
  },
  sources: [],
};

/* ---------- Review decisions: Approve / Ignore ---------- */

const decisionKey = (database, collection, indexName) => `${database}|${collection}|${indexName}`;

const isoOf = (d) => (d instanceof Date ? d.toISOString() : d);

/** A decision as it sits on a report row. */
const rowDecision = (d) => ({
  _id: String(d._id),
  status: d.decision,
  reason: d.reason || '',
  decidedBy: d.decidedBy,
  decidedAt: isoOf(d.decidedAt),
});

/** A decision as stored — what the write endpoints answer with. */
const storedDecision = (d) => ({
  _id: String(d._id),
  cluster: d.cluster,
  database: d.database,
  collection: d.collectionName,
  indexName: d.indexName,
  kind: d.kind,
  decision: d.decision,
  reason: d.reason || '',
  decidedBy: d.decidedBy,
  decidedAt: isoOf(d.decidedAt),
  sizeBytes: d.sizeBytes ?? null,
});

// ?decision= on the report. 'open' is the working list: nothing decided yet, or
// approved and still waiting for its drop.
const DECISION_FILTERS = {
  all: () => true,
  open: (r) => r.decision?.status !== 'IGNORED',
  approved: (r) => r.decision?.status === 'APPROVED',
  ignored: (r) => r.decision?.status === 'IGNORED',
};

/**
 * Every decision on one cluster, keyed by index. Never throws: without the
 * decisions the report still stands, just without its badges — `error` says so.
 */
async function decisionsFor(clusterKey) {
  try {
    const rows = await IndexDecision.find({ cluster: clusterKey }).lean();
    return { map: new Map(rows.map((d) => [decisionKey(d.database, d.collectionName, d.indexName), d])), error: null };
  } catch (err) {
    return { map: new Map(), error: err.message };
  }
}

/**
 * Put each row's decision on it, and keep ignored indexes out of the counts.
 *
 * Ignored rows leave the lists unless `showIgnored`, but they never count —
 * shown or not, an index someone decided to keep is not a finding.
 */
function applyDecisions(body, decisions, { filter = 'open' } = {}) {
  const attach = (row) => {
    const d = decisions.get(decisionKey(row.database, row.collection, row.indexName));
    // A decision about other keys was about another index of the same name.
    return { ...row, decision: d && sameJson(d.keys, row.keys) ? rowDecision(d) : null };
  };
  const unused = body.data.unused.map(attach);
  const redundant = body.data.redundant.map(attach);
  const live = DECISION_FILTERS.open;
  const keep = DECISION_FILTERS[filter] || DECISION_FILTERS.open;
  const count = (rows, status) => rows.filter((r) => r.decision?.status === status).length;
  const bytes = (rows) => rows.reduce((n, r) => n + (r.sizeBytes || 0), 0);
  const bytesOf = (rows, status) => bytes(rows.filter((r) => r.decision?.status === status));
  const approvedUnused = count(unused, 'APPROVED');
  const approvedRedundant = count(redundant, 'APPROVED');
  const ignoredUnused = count(unused, 'IGNORED');
  const ignoredRedundant = count(redundant, 'IGNORED');

  return {
    ...body,
    data: { ...body.data, unused: unused.filter(keep), redundant: redundant.filter(keep) },
    summary: {
      ...body.summary,
      // Never counting ignored indexes, whichever rows the filter shows.
      unusedCount: unused.filter(live).length,
      unusedBytes: bytes(unused.filter(live)),
      redundantCount: redundant.filter(live).length,
      redundantBytes: bytes(redundant.filter(live)),
      approvedCount: approvedUnused + approvedRedundant,
      ignoredCount: ignoredUnused + ignoredRedundant,
      approvedUnusedCount: approvedUnused,
      approvedRedundantCount: approvedRedundant,
      ignoredUnusedCount: ignoredUnused,
      ignoredRedundantCount: ignoredRedundant,
      // Sizes beside the counts: approved bytes are what the pending drops will
      // free; ignored bytes are what was knowingly kept.
      approvedUnusedBytes: bytesOf(unused, 'APPROVED'),
      approvedRedundantBytes: bytesOf(redundant, 'APPROVED'),
      ignoredUnusedBytes: bytesOf(unused, 'IGNORED'),
      ignoredRedundantBytes: bytesOf(redundant, 'IGNORED'),
    },
  };
}

/**
 * The flagged row a decision is about, from the cached scan. A decision can
 * only be made on an index the report actually lists — and its keys are taken
 * from the scan, never from the request.
 */
function findFlagged({ clusterKey, database, collection, indexName, kind, minDays }) {
  for (const [name, value] of Object.entries({ cluster: clusterKey, database, collection, indexName })) {
    if (!value || typeof value !== 'string') throw ApiError.badRequest(`${name} is required`);
  }
  const cluster = clusters.clusters.find((c) => c.key === clusterKey);
  if (!cluster) throw ApiError.badRequest(`Cluster "${clusterKey}" is not configured`);
  const entry = cache.get(cluster.key);
  // The catalog phase is enough to decide on a redundant index.
  const raw = entry?.result || entry?.partial;
  if (!raw) {
    throw new ApiError(409, 'This cluster has not been scanned yet — open Index Health and let the scan finish first');
  }
  const days = minDays === undefined || minDays === '' ? DEFAULT_MIN_DAYS : Number(minDays);
  const { data } = buildResponse(cluster, raw, { database, search: null, minDays: days });
  const match = (r) => r.collection === collection && r.indexName === indexName;
  const unused = data.unused.find(match);
  const redundant = data.redundant.find(match);
  if (kind !== undefined && kind !== '' && !IndexDecision.KINDS.includes(kind)) {
    throw ApiError.badRequest('kind must be unused or redundant');
  }
  // The list asked for when the index is on it; otherwise whichever it is on.
  const found = kind === 'redundant' && redundant ? 'redundant' : unused ? 'unused' : redundant ? 'redundant' : null;
  if (!found) {
    throw new ApiError(404, `${database}.${collection} index "${indexName}" is not in the latest scan's unused or redundant list`);
  }
  return { cluster, row: found === 'unused' ? unused : redundant, kind: found };
}

/** POST /dashboard/dba/index-health/decisions — Approve or Ignore one index. */
async function setDecision({ clusterKey, database, collection, indexName, kind: askedKind, decision, reason, minDays, user, req }) {
  if (!IndexDecision.DECISIONS.includes(decision)) throw ApiError.badRequest('decision must be APPROVED or IGNORED');
  const why = String(reason || '').trim();
  // Keeping an index the report calls dead is the decision that needs a why.
  if (decision === 'IGNORED' && why.length < 5) {
    throw ApiError.badRequest('A reason of at least 5 characters is required to ignore an index');
  }
  const known = clusters.clusters.find((c) => c.key === clusterKey);
  if (known) await ensureLoaded(known);
  const { cluster, row, kind } = findFlagged({ clusterKey, database, collection, indexName, kind: askedKind, minDays });

  const filter = { cluster: cluster.key, database, collectionName: collection, indexName };
  const previous = await IndexDecision.findOne(filter).lean();
  const doc = await IndexDecision.findOneAndUpdate(
    filter,
    {
      $set: {
        clusterLabel: cluster.label,
        keys: row.keys,
        kind,
        // For a redundant index, every index that duplicates or covers it.
        coveredBy: kind === 'redundant' ? row.coveredByAll || [] : [],
        decision,
        reason: why.slice(0, 500),
        sizeBytes: row.sizeBytes ?? null,
        decidedBy: { userId: String(user.userId), userName: user.userName },
        decidedAt: new Date(),
      },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  ).lean();

  const verb = decision === 'APPROVED' ? 'approved for drop' : 'ignored';
  await auditService.record({
    action: decision === 'APPROVED' ? 'APPROVE' : 'IGNORE',
    index: { _id: null, indexName },
    user,
    previousValues: previous ? storedDecision(previous) : null,
    newValues: storedDecision(doc),
    details: `${kind === 'unused' ? 'Unused' : 'Redundant'} index "${indexName}" on ${cluster.label} ${database}.${collection} was ${verb}${doc.reason ? ` — ${doc.reason}` : ''}`,
    req,
  });

  return storedDecision(doc);
}

/** DELETE /dashboard/dba/index-health/decisions — take a decision back. */
async function clearDecision({ id, user, req }) {
  if (!/^[a-f0-9]{24}$/i.test(String(id || ''))) throw ApiError.badRequest('A valid decision id is required');
  // Not checked against the scan: a decision must stay revocable even after
  // its index has gone from the report (dropped, or used again).
  const previous = await IndexDecision.findByIdAndDelete(id).lean();
  if (!previous) throw new ApiError(404, 'No such decision — it may already have been revoked');
  const { cluster: clusterKey, database, collectionName: collection, indexName } = previous;

  await auditService.record({
    action: 'REVOKE',
    index: { _id: null, indexName },
    user,
    previousValues: storedDecision(previous),
    newValues: null,
    details: `${previous.decision === 'APPROVED' ? 'Approval' : 'Ignore'} of index "${indexName}" on ${previous.clusterLabel || clusterKey} ${database}.${collection} was revoked`,
    req,
  });
  return storedDecision(previous);
}

/**
 * GET /dashboard/dba/index-health
 *
 * `scan.status`:
 *   ready       the answer is from a finished scan (`generatedAt`).
 *   refreshing  a newer scan is running; the answer is the previous one.
 *   partial     the first scan is still running, but its catalog phase is in:
 *               redundant indexes are complete, unused and collections are not
 *               yet — poll. See `scan.sections`.
 *   running     the first scan is still running; the answer is empty — poll.
 *   failed      the scan failed (`error`); a previous answer is kept if any.
 *
 * A finished scan is saved and served for CACHE_TTL_MS (6 h) — across restarts
 * and server instances — with a refresh started in the background after that.
 * `refresh=true` (the Rescan button) starts one at once.
 */
async function getIndexHealth({ clusterKey, database, search, minDays, refresh, decision, showIgnored }) {
  if (!clusterKey || clusterKey === 'unassigned') {
    throw ApiError.badRequest('cluster is required — index health is read one cluster at a time');
  }
  const cluster = clusters.clusters.find((c) => c.key === clusterKey);
  if (!cluster) throw ApiError.badRequest(`Cluster "${clusterKey}" is not configured`);

  const days = minDays === undefined || minDays === '' ? DEFAULT_MIN_DAYS : Number(minDays);
  if (!Number.isFinite(days) || days < 0) throw ApiError.badRequest('minDays must be a non-negative number');
  // ?showIgnored=true is kept as another way of asking for all of them.
  const filter = decision
    ? String(decision).toLowerCase()
    : String(showIgnored || '').toLowerCase() === 'true'
      ? 'all'
      : 'open';
  if (!DECISION_FILTERS[filter]) throw ApiError.badRequest('decision must be all, open, approved or ignored');

  let entry = await ensureLoaded(cluster);
  const stale = !entry.result || Date.now() - entry.finishedAt > CACHE_TTL_MS;
  const wantsRefresh = String(refresh || '').toLowerCase() === 'true';
  if (stale || wantsRefresh) entry = startScan(cluster);

  // A first scan: wait briefly for its catalog phase (or for the whole of it,
  // on a small cluster) rather than make the page poll for something nearly in.
  if (entry.running && !entry.result && !entry.partial) {
    await Promise.race([entry.running, entry.catalogReady, new Promise((r) => setTimeout(r, FIRST_WAIT_MS))]);
  }

  const raw = entry.result || entry.partial || null;
  const status = entry.running
    ? entry.result
      ? 'refreshing'
      : entry.partial
        ? 'partial'
        : 'running'
    : entry.error && !entry.result
      ? 'failed'
      : 'ready';
  let body = EMPTY;
  let decisionsError = null;
  if (raw) {
    const decisions = await decisionsFor(cluster.key);
    decisionsError = decisions.error;
    body = applyDecisions(
      buildResponse(cluster, raw, { database: database ? String(database) : null, search, minDays: days }),
      decisions.map,
      { filter }
    );
  }
  const full = Boolean(entry.result);

  return {
    ...body,
    scan: {
      status,
      // 'full' — every section is complete; 'catalog' — only redundant is.
      phase: full ? 'full' : raw ? 'catalog' : null,
      sections: {
        redundant: raw ? 'ready' : 'pending',
        unused: full ? 'ready' : 'pending',
        collections: full ? 'ready' : 'pending',
      },
      // Whether the one-call fast phase works on this cluster, and why not.
      catalog: raw?.catalog || null,
      startedAt: entry.startedAt ? entry.startedAt.toISOString() : null,
      generatedAt: entry.finishedAt ? entry.finishedAt.toISOString() : null,
      error: entry.error || null,
    },
    // Set when decisions could not be read: rows then carry `decision: null`.
    decisionsError,
  };
}

/**
 * The last finished scan's summary for one cluster, or null — WITHOUT starting
 * a scan. For the dashboard, which must answer fast and must not be the thing
 * that sets a full index sweep of a customer's cluster going.
 */
async function getCachedSummary(clusterKey, { minDays = DEFAULT_MIN_DAYS } = {}) {
  const cluster = clusters.clusters.find((c) => c.key === clusterKey);
  // Reading the saved scan is one small query — not a scan, so still allowed here.
  const entry = cluster ? await ensureLoaded(cluster) : null;
  const scan = {
    status: !entry ? 'none' : entry.running ? (entry.result ? 'refreshing' : 'running') : entry.error && !entry.result ? 'failed' : entry.result ? 'ready' : 'none',
    generatedAt: entry?.finishedAt ? entry.finishedAt.toISOString() : null,
  };
  if (!entry?.result) return { summary: null, scan };
  // Ignored indexes are kept out of the dashboard's counts too.
  const { map } = await decisionsFor(cluster.key);
  const body = applyDecisions(buildResponse(cluster, entry.result, { database: null, search: null, minDays }), map);
  return { summary: body.summary, scan };
}

/**
 * Take indexes that have just been dropped out of a cluster's scan — in memory
 * and in the saved copy — so the report stops listing them without a rescan.
 * `dropped` is [{ database, collection, indexName }]. Never throws.
 */
async function forgetIndexes(clusterKey, dropped) {
  try {
    const entry = cache.get(clusterKey);
    if (!entry?.result || !dropped.length) return;
    for (const d of dropped) {
      const col = entry.result.collections.find((c) => c.database === d.database && c.collection === d.collection);
      if (!col) continue;
      col.indexes = col.indexes.filter((i) => i.name !== d.indexName);
      col.usage = col.usage.filter((u) => u.name !== d.indexName);
    }
    await saveScan(clusterKey, entry);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[index-health] Could not update the scan after drops:', err.message);
  }
}

module.exports = {
  getIndexHealth,
  forgetIndexes,
  getCachedSummary,
  setDecision,
  clearDecision,
  findRedundant,
  DEFAULT_MIN_DAYS,
  _cache: cache,
};
