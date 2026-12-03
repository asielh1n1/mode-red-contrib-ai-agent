'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const registerRagStore = require('../lib/rag-store');
const registerRagIndexer = require('../lib/rag-indexer');
const registerRagTool = require('../lib/rag-tool');
const backend = require('../lib/rag-backend');

// A Node-RED stand-in that can create any of the RAG nodes, resolve a store by id and capture
// what a node sends: enough to run the real nodes against the in-memory store.
function harness() {
  const nodes = new Map();
  const constructors = new Map();
  const RED = {
    nodes: {
      createNode(node, nodeConfig) {
        Object.assign(node, nodeConfig);
        node._flow = { getSetting: () => undefined };
        node.statusHistory = [];
        node.status = (status) => node.statusHistory.push(status);
        node.warnings = [];
        node.warn = (message) => node.warnings.push(message);
        node.errors = [];
        node.error = (error) => node.errors.push(error);
        node.sent = [];
        node.send = (msg) => node.sent.push(msg);
        const handlers = {};
        node.on = (event, handler) => {
          (handlers[event] = handlers[event] || []).push(handler);
        };
        node.emit = (event, ...args) => (handlers[event] || []).forEach((handler) => handler(...args));
        nodes.set(node.id, node);
      },
      getNode: (id) => nodes.get(id) || null,
      registerType: (type, constructor) => constructors.set(type, constructor),
      eachNode: (callback) => nodes.forEach(callback),
      getWorkspace: () => null,
    },
    auth: { needsPermission: () => (req, res, next) => next() },
    util: { evaluateNodeProperty: (value) => value },
    httpAdmin: { get: () => {}, post: () => {} },
    settings: {},
  };
  registerRagStore(RED);
  registerRagIndexer(RED);
  registerRagTool(RED);
  function create(type, config) {
    const Constructor = constructors.get(type);
    const node = Object.create(Constructor.prototype);
    Object.assign(node, { id: config.id, z: 'flow-1' });
    Constructor.call(node, config);
    return node;
  }
  // The embedding model is a model config node: register it first, then point the store at it.
  function embeddingModelFor(storeId, options = {}) {
    const id = `${storeId}-model`;
    nodes.set(id, {
      id,
      type: 'ai-agent-model',
      provider: options.provider || 'openai',
      model: options.model || 'text-embedding-3-small',
      baseUrl: '',
      apiKeyValueType: 'str',
      credentials: { apiKey: 'sk-test' },
    });
    return id;
  }
  return { RED, nodes, create, embeddingModelFor };
}

function input(node, msg) {
  return new Promise((resolve) => {
    node.emit('input', msg, node.send, (error) => resolve(error));
  });
}

test('the indexer shows a store configuration error on its own node', async () => {
  const { nodes, create } = harness();
  // An embedding model without dimensions: the store is created but not configured.
  nodes.set('no-dims-model', {
    id: 'no-dims-model',
    type: 'ai-agent-model',
    provider: 'ollama',
    model: 'nomic-embed-text',
    embeddingDimensions: '',
    apiKeyValueType: 'str',
    credentials: {},
  });
  create('rag-store', { id: 'store-nodims', ragKind: 'memory', embeddingModel: 'no-dims-model' });
  const indexer = create('rag-indexer', { id: 'idx-nodims', store: 'store-nodims' });
  assert.equal(indexer.statusHistory.at(-1).fill, 'yellow');
  assert.match(indexer.warnings.join(' '), /dimensions/i);
  const error = await input(indexer, { payload: 'texto' });
  assert.ok(error instanceof Error);
  assert.match(error.message, /nomic-embed-text/);
  assert.equal(indexer.sent.length, 0);
});

test('the RAG tool is announced to the agent with a query parameter', () => {
  const { create, embeddingModelFor } = harness();
  create('rag-store', { id: 'store-9', ragKind: 'memory', embeddingModel: embeddingModelFor('store-9', { provider: 'openai', model: 'text-embedding-3-small', dimensions: '32' }) });
  const tool = create('tool-rag', { id: 'tool-9', name: 'Buscar productos', store: 'store-9' });
  assert.equal(tool.toolName, 'buscar_productos');
  assert.deepEqual(tool.parameters.required, ['query']);
  assert.equal(tool.parameters.properties.query.type, 'string');
});

test('both editors ship every field the runtime reads', () => {
  const indexer = fs.readFileSync(path.join(__dirname, '..', 'lib', 'rag-indexer.html'), 'utf8');
  for (const field of ['store', 'operation', 'chunkSize', 'chunkOverlap']) {
    assert.match(indexer, new RegExp(`id="node-input-${field}"`), `rag-indexer needs ${field}`);
  }
  // The document always comes in msg.payload, so a text source field must not come back, and the
  // result is always payload too: there is no result-property field.
  assert.doesNotMatch(indexer, /id="node-input-textSource"/);
  assert.doesNotMatch(indexer, /returnProperty/);
  // Metadata and document id are typed values, each with its own type field.
  for (const field of ['metadataSource', 'documentIdSource']) {
    assert.match(indexer, new RegExp(`id="node-input-${field}"`), `rag-indexer needs ${field}`);
    assert.match(indexer, new RegExp(`id="node-input-${field}Type"`), `${field} needs a type field`);
  }
  const tool = fs.readFileSync(path.join(__dirname, '..', 'lib', 'rag-tool.html'), 'utf8');
  for (const field of ['name', 'toolName', 'description', 'store', 'topK', 'minScore']) {
    assert.match(tool, new RegExp(`id="node-input-${field}"`), `tool-rag needs ${field}`);
  }
  assert.doesNotMatch(tool, /returnProperty/);
});

test('hit formatting numbers the passages and keeps the source', () => {
  const text = registerRagTool.hitsToText(
    [
      { text: 'Uno', metadata: { source: 'a.txt' } },
      { text: 'Dos', metadata: {} },
    ],
    0,
  );
  assert.match(text, /\[1\] \(a\.txt\)\nUno/);
  assert.match(text, /\[2\]\nDos/);
  assert.match(registerRagTool.hitsToText([], 0), /No matching passages/);
});

