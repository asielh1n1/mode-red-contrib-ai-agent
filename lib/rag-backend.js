'use strict';

const { Document } = require('@langchain/core/documents');
const { randomUUID } = require('node:crypto');
const { readNodeRedEnv } = require('./node-env');
const catalog = require('./catalog');

// One exchange between an embedding provider and a vector store. Everything below this line is
// shared by every backend, so the RAG nodes never know which store is under them: they call
// `add`, `remove`, `search` and `stats` and the same code runs against Postgres or in-memory.

const STORE_KINDS = ['memory', 'postgres'];

// An embedding model is chosen per RAG, not per agent, because changing it changes the stored
// vectors: the store remembers the model and the dimensions its table was built with.
//
// No model name or dimension is listed on purpose. Like the model node, the user types the model
// (or copies one from the provider's own catalog) and the value is never assumed: a store without
// a model is not configured, it does not fall back to one the package happens to know.
const EMBEDDING_PROVIDERS = catalog;

const EMBEDDING_PROVIDER_ORDER = catalog.PROVIDER_ORDER;

function embeddingProviderOf(value) {
  const key = String(value || '').trim();
  return EMBEDDING_PROVIDERS[key];
}

// The largest vector a provider documents today; anything above it is a typo, not a dimension.
const MAX_EMBEDDING_DIMENSIONS = 8192;

function storeKindOf(node) {
  return STORE_KINDS.includes(node && node.ragKind) ? node.ragKind : 'memory';
}

// --- Embeddings --------------------------------------------------------------------------------

// The API key follows the same contract as the model config node: a literal stored as a
// credential, or the name of a Node-RED environment variable. The server's process.env is not
// consulted, so a secret never has to live in the flow.
function embeddingApiKey(node) {
  const host = guardNode(node);
  if (host.embeddingKeyType === 'env') {
    return String(readNodeRedEnv(host, host.embeddingKeyEnv || '') || '').trim();
  }
  return String(host.credentials?.embeddingApiKey || '').trim();
}

// A deleted or absent host has no flow environment, so an environment variable is read as empty
// instead of failing: the error then names the missing key, not the node.
function guardNode(node) {
  if (!node || typeof node !== 'object') {
    return {};
  }
  return node;
}

// The name a user recognizes: the label first, then the model name, then the id as a last resort.
// A message that repeats an internal id makes the user hunt the node instead of fixing it.
function modelLabel(model) {
  const source = guardNode(model);
  return String(source.name || '').trim() || String(source.model || '').trim() || String(source.id || '').trim() || 'the model';
}

function parseDimensions(value) {
  const dimensions = Number(value);
  return Number.isInteger(dimensions) && dimensions > 0 && dimensions <= MAX_EMBEDDING_DIMENSIONS ? dimensions : 0;
}

function embeddingSettings(node) {
  const providerId = embeddingProviderOf(node.embeddingProvider);
  const entry = EMBEDDING_PROVIDERS[providerId];
  const model = String(node.embeddingModel || '').trim();
  return {
    provider: providerId,
    label: entry.label,
    model,
    baseUrl: String(node.embeddingBaseUrl || '').trim() || entry.baseUrl,
    apiKey: embeddingApiKey(node),
    keyType: node.embeddingKeyType === 'env' ? 'env' : 'str',
    keyName: String(node.embeddingKeyEnv || '').trim(),
  };
}

// The settings of a `model` node whose type is embedding. The provider, the endpoint and the key
// come from that node, so the RAG store never repeats a provider configuration: it only adds what
// is specific to the vector column.
function embeddingSettingsFromModel(model) {
  const source = model || {};
  const providerId = String(source.provider || '').trim();
  
  return {
    provider: providerId,
    label: (EMBEDDING_PROVIDERS[providerId] && EMBEDDING_PROVIDERS[providerId].label) || providerId || 'Embedding',
    model: String(source.model || '').trim(),
    baseUrl: String(source.baseUrl || '').trim(),
    apiKey: resolveModelApiKey(source),
    keyType: source.apiKeyValueType === 'env' ? 'env' : 'str',
    keyName: String(source.apiKeyValue || '').trim(),
  };
}

// The same contract the agent uses to read the key of a model node.
function resolveModelApiKey(model) {
  const source = guardNode(model);
  const fromEnv = source.apiKeyValueType === 'env' || source.apiKeyType === 'env';
  if (fromEnv) {
    const name = String(source.apiKeyValue || source.apiKeyEnv || '').trim();
    return String(readNodeRedEnv(source, name) || '').trim();
  }
  return String(source.credentials?.apiKey || source.apiKey || '').trim();
}

// Resolved lazily, like the chat models, so Node-RED starts even when the embedding package has
// not been installed for this deployment. Tests may replace `createEmbeddings.impl` to run the
// real stores with a local, deterministic embedder instead of calling a paid provider.
function createEmbeddings(settings) {
  if (typeof createEmbeddings.impl === 'function') {
    return createEmbeddings.impl(settings);
  }
  if (typeof createEmbeddings.modelFactory === 'function') {
    return createEmbeddings.modelFactory(settings);
  }
  
  const { createEmbeddings: fromFactory } = require('./model-factory');
  return fromFactory({
    provider: settings.provider,
    model: settings.model,
    apiKey: settings.apiKey,
    baseUrl: settings.baseUrl,
    dimensions: settings.dimensions,
  });
}

// One real embedding, used by the dialog to prove the key, the model and the dimensions work
// before anything is written to a table. The size is read from the vector the API returns, so
// dimensions never come from a hardcoded table. When a size is already known it is sent, which
// keeps this a real check of the configured value; otherwise the model's own default size is
// returned (0 means the provider did not report a vector).
async function probeEmbedding(settings) {
  const embeddings = createEmbeddings(settings);
  const vector = await embeddings.embedQuery('ping');
  return { dimensions: Array.isArray(vector) ? vector.length : 0 };
}

// --- Text splitting ----------------------------------------------------------------------------

const DEFAULT_CHUNK_SIZE = 1000;
const DEFAULT_CHUNK_OVERLAP = 150;

// Paragraphs first, then lines, then sentences, then words: the smallest separator that keeps
// each piece under the limit. This mirrors RecursiveCharacterTextSplitter, which `@langchain/core`
// 1.4 does not ship (it is in `@langchain/textsplitters`), so the few dozen lines live here
// instead of adding a package for them.
const SEPARATORS = [
  { pattern: /\n{2,}/, join: '\n\n' },
  { pattern: /\n/, join: '\n' },
  { pattern: /(?<=[.!?])\s+/, join: ' ' },
  { pattern: /\s+/, join: ' ' },
];

function splitText(text, size = DEFAULT_CHUNK_SIZE, overlap = DEFAULT_CHUNK_OVERLAP) {
  const source = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
  if (!source) {
    return [];
  }
  const limit = Math.max(1, Math.floor(size));
  const keep = Math.max(0, Math.min(Math.floor(overlap), Math.floor(limit / 2)));
  return splitRecursive(source, limit, keep, 0);
}

function splitRecursive(text, limit, overlap, depth) {
  if (text.length <= limit) {
    return [text];
  }
  if (depth >= SEPARATORS.length) {
    return hardSplit(text, limit, overlap);
  }
  const { pattern, join } = SEPARATORS[depth];
  const pieces = text.split(pattern).filter((piece) => piece.trim());
  if (pieces.length <= 1) {
    return splitRecursive(text, limit, overlap, depth + 1);
  }
  const chunks = [];
  let current = '';
  for (const piece of pieces) {
    const candidate = current ? `${current}${join}${piece}` : piece;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    if (current.trim()) {
      chunks.push(current.trim());
    }
    if (piece.length > limit) {
      chunks.push(...splitRecursive(piece, limit, overlap, depth + 1));
      current = '';
      continue;
    }
    const carried = overlap ? tail(current, overlap) : '';
    current = carried ? `${carried}${join}${piece}` : piece;
    if (current.length > limit) {
      current = piece;
    }
  }
  if (current.trim()) {
    chunks.push(current.trim());
  }
  return chunks;
}

function tail(text, length) {
  if (!length || !text) {
    return '';
  }
  return text.slice(Math.max(0, text.length - length));
}

function hardSplit(text, limit, overlap) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    chunks.push(text.slice(start, start + limit));
    start += limit - overlap;
    if (limit - overlap <= 0) {
      break;
    }
  }
  return chunks.filter((chunk) => chunk.trim());
}

// Turns one document (text + metadata) into the list of chunks that get embedded. Each chunk
// carries the metadata plus where it came from, so a search result can be traced back.
function documentChunks(text, metadata, options = {}) {
  const size = Number(options.chunkSize) > 0 ? Number(options.chunkSize) : DEFAULT_CHUNK_SIZE;
  const overlap = Number(options.chunkOverlap) >= 0 ? Number(options.chunkOverlap) : DEFAULT_CHUNK_OVERLAP;
  const pieces = splitText(text, size, overlap);
  const base = metadata && typeof metadata === 'object' ? metadata : {};
  return pieces.map((pageContent, index) =>
    new Document({
      pageContent,
      metadata: { ...base, chunk: index, chunks: pieces.length },
    }),
  );
}

// --- Stores ------------------------------------------------------------------------------------

// The connection is memoised by store node id, like the checkpointer of the memory node: a
// redeploy creates new node instances but the pool must not be opened twice for the same store.
const stores = new Map();

function storeKey(node) {
  return node && node.id ? String(node.id) : null;
}

function postgresPoolConfig(url, password) {
  if (!url) {
    throw new Error('The PostgreSQL connection string is not configured');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('The PostgreSQL connection string is not a valid URL');
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
    throw new Error('The PostgreSQL connection string must start with postgres:// or postgresql://');
  }
  // An optional credential overrides the password written in the URL, so a flow can keep the
  // address readable while the secret stays encrypted.
  if (password && !parsed.password) {
    parsed.password = password;
  }
  return {
    connectionString: parsed.toString(),
    max: 4,
  };
}

function tableNameOf(node) {
  const value = String(node.tableName || '').trim();
  if (!value) {
    return 'ai_agents_rag';
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error('The table name must start with a letter or underscore and contain only letters, digits and underscores');
  }
  return value;
}

function collectionNameOf(node) {
  return String(node.collectionName || '').trim() || 'default';
}

async function buildPostgresStore(node, settings) {
  const { PGVectorStore } = require('@langchain/pgvector');
  const embeddings = createEmbeddings(settings);
  const table = tableNameOf(node);
  // A collection per RAG name keeps several knowledge bases in one table apart, which is what
  // the store's own collection table is for. Older pgvector builds without it still work when no
  // collection is configured.
  const collectionTable = `${table}_collections`;
  const store = await PGVectorStore.initialize(embeddings, {
    postgresConnectionOptions: postgresPoolConfig(
      String(node.resolvedDatabaseUrl || node.databaseUrl || '').trim(),
      node.databasePassword,
    ),
    tableName: table,
    collectionTableName: collectionTable,
    collectionName: collectionNameOf(node),
    schemaName: String(node.databaseSchema || '').trim() || null,
    distanceStrategy: 'cosine',
    dimensions: settings.dimensions,
    scoreNormalization: 'similarity',
    chunkSize: 200,
  });
  await ensureHnswIndex(store, table, settings.dimensions);
  return store;
}

// HNSW makes a search on a large RAG a query instead of a full scan. It is created once: if the
// extension or the version does not support it, the store keeps working with an exact scan.
async function ensureHnswIndex(store, table, dimensions) {
  try {
    await store.createHnswIndex({ dimensions, namespace: `${table}_hnsw` });
  } catch {
    // Best effort: an old pgvector or an index name already used does not stop the node.
  }
}

// In-memory store: ideal for demos and for trying a flow before wiring a database, but it lives
// in this Node-RED process and is empty again after a restart.
function buildMemoryStore() {
  return new MemoryVectorStore();
}

// Hand-written because `@langchain/core` 1.4 exports VectorStore but not MemoryVectorStore (it
// moved to `@langchain/classic`), and pulling that whole package in would be heavier than this.
const { VectorStore } = require('@langchain/core/vectorstores');
const { Embeddings } = require('@langchain/core/embeddings');

class MemoryEmbeddings extends Embeddings {
  constructor() {
    super({});
  }

  async embedDocuments(texts) {
    return texts.map((text) => this.hash(String(text)));
  }

  async embedQuery(text) {
    return this.hash(String(text));
  }

  // A local, deterministic vector: no provider call, no cost, and similar words still land close
  // enough for a demo. It is not a semantic embedding and is never used for a real RAG.
  hash(text) {
    const size = 64;
    const vector = new Array(size).fill(0);
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    for (const word of words) {
      let hash = 2166136261;
      for (let index = 0; index < word.length; index += 1) {
        hash ^= word.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
      }
      vector[Math.abs(hash) % size] += 1;
    }
    const norm = Math.hypot(...vector) || 1;
    return vector.map((value) => value / norm);
  }
}

class MemoryVectorStore extends VectorStore {
  constructor() {
    super(new MemoryEmbeddings());
    this.rows = [];
  }

  _vectorstoreType() {
    return 'memory';
  }

  async addVectors(vectors, documents) {
    for (let index = 0; index < vectors.length; index += 1) {
      this.rows.push({
        id: `${Date.now()}-${this.rows.length}`,
        vector: vectors[index],
        document: documents[index],
      });
    }
  }

  async addDocuments(documents) {
    const vectors = await this.embeddings.embedDocuments(documents.map((document) => document.pageContent));
    return this.addVectors(vectors, documents);
  }

  async similaritySearchVectorWithScore(query, k) {
    const scored = this.rows.map((row) => {
      const dot = row.vector.reduce((sum, value, index) => sum + value * (query[index] || 0), 0);
      return [row.document, dot];
    });
    return scored.sort((a, b) => b[1] - a[1]).slice(0, k);
  }

  async delete() {
    this.rows = [];
  }
}

async function buildStore(node, settings) {
  const kind = storeKindOf(node);
  if (kind === 'postgres') {
    return buildPostgresStore(node, settings);
  }
  return buildMemoryStore();
}

// Returns the ready store for a node. The embedding settings come from the model node the store
// points at (its `modelNode`, resolved by the store node when it is deployed), so a change of
// model in that one place rebuilds the connection with the new provider and dimensions.
async function getStore(node, msg) {
  let settings = node && node.modelNode ? embeddingSettingsFromModel(node.modelNode) : embeddingSettings(node);
  const kind = storeKindOf(node);
  const key = storeKey(node);
  const dimensions = node.embeddingDimensions;
  settings.dimensions = dimensions
  // An unsaved node (the editor test button) has no id to memoise against and must not reuse the
  // deployed connection.
  if (!key) {
    return { store: await buildStore(node, settings), settings, kind, temporary: true };
  }
  const fingerprint = `${kind}|${settings.provider}|${settings.model}|${dimensions}|${
    kind === 'postgres' ? `${node.resolvedDatabaseUrl || node.databaseUrl}|${node.databaseSchema}|${tableNameOf(node)}|${collectionNameOf(node)}` : ''
  }`;
  const cached = stores.get(key);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.entry;
  }
  if (cached) {
    await releaseEntry(cached.entry);
    stores.delete(key);
  }
  const store = await buildStore(node, settings);
  const entry = { store, settings, kind, temporary: false, dimensions };
  stores.set(key, { fingerprint, entry });
  return entry;
}

async function releaseEntry(entry) {
  if (!entry || !entry.store) {
    return;
  }
  if (typeof entry.store.end === 'function') {
    await entry.store.end().catch(() => {});
  }
}

async function closeStore(node) {
  const key = storeKey(node);
  if (!key) {
    return;
  }
  const cached = stores.get(key);
  if (!cached) {
    return;
  }
  stores.delete(key);
  await releaseEntry(cached.entry);
}

// --- Operations --------------------------------------------------------------------------------

// Indexing writes chunks with their metadata. The id column of a pgvector table is a UUID, so a
// chunk id must be one too: a readable prefix is only used for the in-memory store.
async function addTexts(node, msg, text, metadata, options = {}) {
  const { store, kind, dimensions } = await getStore(node, msg);
  const chunks = documentChunks(text, metadata, options);
  if (!chunks.length) {
    return { indexed: 0, chunks: 0, dimensions, ids: [] };
  }
  const ids = chunks.map((_chunk, index) => (kind === 'postgres' ? randomUUID() : `${options.documentId || 'doc'}-${index}-${randomUUID()}`));
  await store.addDocuments(chunks, { ids });
  return { indexed: chunks.length, chunks: chunks.length, dimensions, ids };
}

function normalizeScore(score) {
  const value = Number(score);
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

async function search(node, msg, query, { topK = 4, minScore = 0, filter = undefined } = {}) {
  const text = String(query == null ? '' : query).trim();
  if (!text) {
    return [];
  }
  const { store } = await getStore(node, msg);
  const limit = Number.isInteger(topK) && topK > 0 ? Math.min(topK, 50) : 4;
  const results = await store.similaritySearchWithScore(text, limit, filter);
  return results
    .map(([document, score]) => ({
      text: document.pageContent,
      metadata: document.metadata || {},
      score: normalizeScore(score),
    }))
    .filter((entry) => entry.score >= minScore);
}

async function remove(node, msg, params = {}) {
  const { store } = await getStore(node, msg);
  if (Array.isArray(params.ids) && params.ids.length) {
    await store.delete({ ids: params.ids });
    return params.ids.length;
  }
  if (params.filter && typeof params.filter === 'object') {
    await store.delete({ filter: params.filter });
    return null;
  }
  throw new Error('A delete needs ids or a metadata filter');
}

// Counts the chunks of this store only: the table is shared by every collection, so counting rows
// without the collection filter would report the chunks of the other knowledge bases too.
async function stats(node, msg) {
  const { store, kind, dimensions } = await getStore(node, msg);
  if (kind === 'memory') {
    return { kind, documents: store.rows ? store.rows.length : 0, dimensions };
  }
  const table = tableNameOf(node);
  const schema = String(node.databaseSchema || '').trim() || 'public';
  const result = await store.pool.query(
    `SELECT count(*)::int AS total
       FROM "${schema}"."${table}" d
       JOIN "${schema}"."${table}_collections" c ON c.uuid = d.collection_id
      WHERE c.name = $1`,
    [collectionNameOf(node)],
  );
  return { kind, documents: result.rows[0]?.total || 0, dimensions };
}

module.exports = {
  STORE_KINDS,
  storeKindOf,
  EMBEDDING_PROVIDERS,
  EMBEDDING_PROVIDER_ORDER,
  embeddingProviderOf,
  embeddingSettings,
  embeddingSettingsFromModel,
  resolveModelApiKey,
  modelLabel,
  createEmbeddings,
  probeEmbedding,
  splitText,
  documentChunks,
  getStore,
  closeStore,
  addTexts,
  search,
  remove,
  stats,
};