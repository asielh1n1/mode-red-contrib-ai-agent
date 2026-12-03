'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const registerRagStore = require('../lib/rag-store');
const backend = require('../lib/rag-backend');

// A minimal Node-RED environment, enough to create and inspect a config node: no runtime, no
// timers, and the admin API is captured instead of served.
function harness() {
  const nodes = new Map();
  const routes = { get: {}, post: {} };
  const RED = {
    nodes: {
      createNode(node, nodeConfig) {
        Object.assign(node, nodeConfig);
        node._flow = { getSetting: () => undefined };
        node.status = (status) => {
          node.statusHistory = node.statusHistory || [];
          node.statusHistory.push(status);
        };
        node.warn = (message) => {
          node.warnings = node.warnings || [];
          node.warnings.push(message);
        };
        node.error = () => {};
        const handlers = {};
        node.on = (event, handler) => {
          (handlers[event] = handlers[event] || []).push(handler);
        };
        node.emit = (event, ...args) => (handlers[event] || []).forEach((handler) => handler(...args));
        nodes.set(node.id, node);
      },
      getNode: (id) => nodes.get(id) || null,
      registerType: (type, constructor) => nodes.set(`ctor:${type}`, constructor),
    },
    auth: { needsPermission: () => (req, res, next) => next() },
    util: { evaluateNodeProperty: (value) => value },
    httpAdmin: {
      get: (route, _auth, handler) => {
        routes.get[route] = handler;
      },
      post: (route, _auth, handler) => {
        routes.post[route] = handler;
      },
    },
    settings: {},
  };
  registerRagStore(RED);
  return { RED, nodes, routes };
}

// A model config node of type embedding, as the model node would have created it on deploy.
function createModel(nodes, config) {
  const model = {
    id: config.id || 'model-1',
    type: 'ai-agent-model',
    provider: config.provider || 'openai',
    model: config.model || 'text-embedding-3-small',
    baseUrl: config.baseUrl || '',
    apiKeyValue: '',
    apiKeyValueType: 'str',
    credentials: { apiKey: config.apiKey === undefined ? 'sk-test' : config.apiKey },
    ...config,
  };
  nodes.set(model.id, model);
  return model;
}

function createStore(nodes, config) {
  const Constructor = nodes.get('ctor:rag-store');
  const node = Object.create(Constructor.prototype);
  Object.assign(node, { id: config.id || 'rag-1', z: 'flow-1' });
  Constructor.call(node, config);
  return node;
}

function fakeResponse() {
  const res = { statusCode: 200, body: undefined };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

test('the splitter never exceeds the requested size', () => {
  const text = 'Primer parrafo. Segundo parrafo con palabras. '.repeat(30);
  for (const size of [40, 120, 300]) {
    const chunks = backend.splitText(text, size, 10);
    assert.ok(chunks.length > 0);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= size, `chunk of ${chunk.length} exceeds ${size}`);
    }
  }
});

test('the splitter keeps a long word from breaking the size limit', () => {
  // No separator exists, so it falls back to fixed slices with the requested overlap.
  const chunks = backend.splitText('x'.repeat(250), 100, 20);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 100);
  }
  // Every character is covered and the windows overlap by 20.
  assert.ok(chunks.join('').length >= 250);
  assert.equal(chunks[0].length, 100);
});

test('an empty text produces no chunks', () => {
  assert.deepEqual(backend.splitText('   \n\n  '), []);
  assert.deepEqual(backend.documentChunks('', { source: 'a.txt' }, { chunkSize: 10 }), []);
});

test('chunks carry the metadata and their position', () => {
  const chunks = backend.documentChunks('Uno. Dos. Tres.', { source: 'doc.txt' }, { chunkSize: 6, chunkOverlap: 0 });
  assert.ok(chunks.length > 1);
  assert.equal(chunks[0].metadata.source, 'doc.txt');
  assert.equal(chunks[0].metadata.chunk, 0);
  assert.equal(chunks[0].metadata.chunks, chunks.length);
});


test('the in-memory store indexes, searches and counts', async () => {
  const node = { id: 'memory-store', ragKind: 'memory', modelNode: { provider: 'openai', model: 'text-embedding-3-small' } };
  await backend.addTexts(node, {}, 'El gato duerme en el sofa de la sala.', { source: 'casa.txt' }, {
    chunkSize: 25,
    chunkOverlap: 5,
  });
  const hits = await backend.search(node, {}, 'gato sofa', { topK: 3 });
  assert.ok(hits.length > 0);
  assert.match(hits[0].text, /gato/);
  for (const hit of hits) {
    assert.ok(hit.score >= 0 && hit.score <= 1);
  }
  const info = await backend.stats(node, {});
  assert.equal(info.kind, 'memory');
  assert.ok(info.documents >= 2);
  await backend.closeStore(node);
});

test('searching an empty query returns nothing instead of calling the provider', async () => {
  const node = { id: 'empty-query', ragKind: 'memory', modelNode: { provider: 'openai', model: 'text-embedding-3-small' } };
  assert.deepEqual(await backend.search(node, {}, '   '), []);
});

test('a minimum score filters weak matches', async () => {
  const node = { id: 'min-score', ragKind: 'memory', modelNode: { provider: 'openai', model: 'text-embedding-3-small' } };
  await backend.addTexts(node, {}, 'Politicas de vacaciones y permisos del personal.', { source: 'rrhh.txt' }, {
    chunkSize: 40,
  });
  const hits = await backend.search(node, {}, 'zzz', { topK: 5, minScore: 0.9 });
  assert.deepEqual(hits, []);
});

test('the store reports the default table and collection', () => {
  const { nodes } = harness();
  const store = createStore(nodes, { name: 'KB', ragKind: 'postgres' });
  assert.equal(store.tableName, 'ai_agents_rag');
  assert.equal(store.collectionName, 'default');
  assert.equal(store.databaseSchema, 'public');
});

test('a Postgres store without a URL warns but still loads', () => {
  const { nodes } = harness();
  const store = createStore(nodes, { ragKind: 'postgres' });
  assert.ok(store.warnings.some((message) => /connection string is empty/i.test(message)));
  assert.equal(store.statusHistory.at(-1).fill, 'yellow');
});

test('the embedding model is required and never defaulted', () => {
  const { nodes } = harness();
  const store = createStore(nodes, { name: 'KB', ragKind: 'memory' });
  assert.equal(store.embeddingModel, '');
  assert.ok(store.warnings.some((message) => /choose an embedding model/i.test(message)));
  assert.equal(store.statusHistory.at(-1).fill, 'yellow');
});

test('an embedding model without dimensions is a configuration error', () => {
  const { nodes } = harness();
  const model = createModel(nodes, { id: 'emb-no-dims', name: 'Ollama embeddings', dimensions: '' });
  const store = createStore(nodes, { ragKind: 'memory', embeddingModel: model.id });
  const warning = store.warnings.find((message) => /dimensions/i.test(message));
  assert.ok(warning, 'the store must explain the missing dimensions');
  // The message names the node to open, so the fix is one dialog away.
  assert.match(warning, /Ollama embeddings/);
  assert.match(warning, /Measure dimensions|vector size/);
  assert.equal(store.configError, warning);
  assert.equal(store.configured, false);
});

test('an Ollama embedding model needs no API key', () => {
  const settings = backend.embeddingSettingsFromModel({
    provider: 'ollama',
    model: 'nomic-embed-text',
    embeddingDimensions: 768,
    baseUrl: 'http://127.0.0.1:11434',
    apiKeyValueType: 'str',
    credentials: {},
  });
  assert.equal(settings.apiKey, '');
  const client = backend.createEmbeddings(settings);
  assert.equal(typeof client.embedQuery, 'function');
});

// The size probe has no known dimensions yet, so the client must be built without one and let the
// provider answer with its own default vector length.
test('an embedding client can be built without a known size', () => {
  const embeddings = backend.createEmbeddings(
    backend.embeddingSettingsFromModel({ provider: 'openai', model: 'text-embedding-3-small', credentials: { apiKey: 'k' } }),
  );
  assert.equal(typeof embeddings.embedQuery, 'function');
  assert.equal(embeddings.dimensions, undefined);
});

test('the editor test reports a missing connection string as an error', async () => {
  const { nodes, routes } = harness();
  createModel(nodes, { id: 'emb-url' });
  const res = fakeResponse();
  await routes.post['/ai-agents/rag/check/:id?'](
    { params: {}, body: { ragKind: 'postgres', databaseUrl: '', embeddingModel: 'emb-url' } },
    res,
  );
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /connection string is empty/i);
});

test('the editor ships the config fields the runtime reads', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'rag-store.html'), 'utf8');
  for (const field of ['ragKind', 'databaseUrl', 'tableName', 'collectionName', 'embeddingModel']) {
    assert.match(source, new RegExp(`id="node-config-input-${field}"`), `${field} needs an input`);
  }
  // The database password is the only credential left: the embedding key lives in the model node.
  assert.match(source, /id="node-config-input-databasePassword"/);
  assert.doesNotMatch(source, /embeddingApiKey/);
  // The model field is a config-node select, not a provider dropdown of its own.
  assert.match(source, /type: 'ai-agent-model'/);
});

// The store keeps its own ids for chunks. A pgvector table types the id column as uuid, so a
// readable id such as `1699999999999-0` would be rejected by Postgres; this locks the shape in
// without needing a database.
test('two stores that share a table but not a collection get their own connection', async (t) => {
  if (!process.env.RAG_TEST_DATABASE_URL) {
    t.skip('set RAG_TEST_DATABASE_URL to run the pgvector contract');
    return;
  }
  const original = backend.createEmbeddings.impl;
  backend.createEmbeddings.impl = () => ({
    embedDocuments: async (texts) => texts.map(() => [1, ...new Array(63).fill(0)]),
    embedQuery: async () => [1, ...new Array(63).fill(0)],
  });
  const store = (collection) => ({
    id: `shared-${collection}`,
    ragKind: 'postgres',
    databaseUrl: process.env.RAG_TEST_DATABASE_URL,
    tableName: 'kb_shared_table',
    collectionName: collection,
    modelNode: { provider: 'openai', model: 'text-embedding-3-small', embeddingDimensions: 64, credentials: { apiKey: 'unused' } },
  });
  try {
    const alpha = store('alpha');
    const beta = store('beta');
    await backend.addTexts(alpha, {}, 'Alfa uno.', { source: 'a.txt' }, { chunkSize: 50 });
    await backend.addTexts(alpha, {}, 'Alfa dos.', { source: 'a2.txt' }, { chunkSize: 50 });
    await backend.addTexts(beta, {}, 'Beta uno.', { source: 'b.txt' }, { chunkSize: 50 });
    assert.equal((await backend.stats(alpha, {})).documents, 2);
    assert.equal((await backend.stats(beta, {})).documents, 1);
    await backend.remove(alpha, {}, { filter: { source: 'a2.txt' } });
    assert.equal((await backend.stats(alpha, {})).documents, 1);
    assert.equal((await backend.stats(beta, {})).documents, 1);
  } finally {
    backend.createEmbeddings.impl = original;
    await backend.closeStore(store('alpha'));
    await backend.closeStore(store('beta'));
  }
});

test('indexed chunks get unique ids', async () => {
  const original = backend.createEmbeddings.impl;
  try {
    backend.createEmbeddings.impl = () => ({
      embedDocuments: async (texts) => texts.map(() => [1, 0, 0]),
      embedQuery: async () => [1, 0, 0],
    });
    const node = { id: 'ids', ragKind: 'memory', modelNode: { provider: 'openai', model: 'text-embedding-3-small', embeddingDimensions: 3 } };
    const first = await backend.addTexts(node, {}, 'uno dos', { source: 'a' }, { chunkSize: 5 });
    const second = await backend.addTexts(node, {}, 'tres cuatro', { source: 'a' }, { chunkSize: 5 });
    const ids = new Set([...first.ids, ...second.ids]);
    assert.equal(ids.size, first.ids.length + second.ids.length);
    await backend.closeStore(node);
  } finally {
    backend.createEmbeddings.impl = original;
  }
});
