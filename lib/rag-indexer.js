'use strict';

const { evaluateTyped } = require('./typed-value');
const { addTexts, remove, stats } = require('./rag-backend');

// The node that fills a knowledge base. It is a plain 1-in/1-out node: a message carrying text
// arrives, the text is split into chunks, embedded and written to the store of the rag-store
// node it points at. Nothing about the backend is known here: the store decides whether the
// chunks go to Postgres or to the in-memory store.
//
// The contract is fixed: the document always comes in `msg.payload` (stated in the node help), so
// there is no source field. Metadata and document id are optional typed values, exactly like a
// core node reads them.
const OPERATIONS = ['index', 'delete'];

function operationOf(value) {
  const key = String(value || '').trim().toLowerCase();
  return OPERATIONS.includes(key) ? key : 'index';
}

// An empty typed value means "the default property", so a flow saved before the field existed
// behaves as it always did.
function typedOrDefault(node, source, type, fallback) {
  const value = source === undefined || source === null ? '' : String(source);
  const kind = type || (value ? 'msg' : '');
  if (!value) {
    return kind === 'str' ? '' : undefined;
  }
  if (kind === 'str') {
    return value;
  }
  return { kind, value };
}

async function resolveTyped(RED, node, descriptor, msg, fallback) {
  if (descriptor === undefined) {
    return fallback;
  }
  if (typeof descriptor === 'string') {
    return descriptor;
  }
  if (descriptor.kind === 'msg') {
    // A typed value built with `msg.` in the field stores only the path in some Node-RED
    // versions, so the prefix is accepted both ways. A path with no value keeps `fallback`.
    const path = String(descriptor.value || '').replace(/^msg\./, '');
    const found = path
      ? path.split('.').reduce((current, part) => (current == null ? undefined : current[part]), msg)
      : undefined;
    if (found !== undefined) {
      return found;
    }
  }
  return evaluateTyped(RED, node, descriptor.value, descriptor.kind, msg);
}

// Metadata is an object when the typed value resolves to one, and JSON text otherwise, so a
// flow can store `{source:'a.pdf'}` typed as a literal string.
function metadataValue(value) {
  if (!value) {
    return undefined;
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : undefined;
}

module.exports = function registerRagIndexer(RED) {
  function RagIndexerNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.name = String(config.name || '').trim();
    node.store = config.store || '';
    node.operation = operationOf(config.operation);
    // A saved flow from before the field was typed still holds a plain property path.
    node.metadataSource = typedOrDefault(node, config.metadataSource, config.metadataSourceType, 'metadata');
    node.documentIdSource = typedOrDefault(node, config.documentIdSource, config.documentIdSourceType, 'documentId');
    node.chunkSize = positiveInteger(config.chunkSize, 1000);
    node.chunkOverlap = nonNegativeInteger(config.chunkOverlap);

    const storeNode = () => (node.store ? RED.nodes.getNode(node.store) : null);

    // The store is a configuration node: its own status is not visible to the user, so whatever
    // stops the store from working is shown on this node, where the flow runs.
    function storeProblem() {
      const store = storeNode();
      if (!store) {
        return { text: 'no store', error: 'Pick a RAG store in the node configuration' };
      }
      if (store.configured === false && store.configError) {
        return { text: 'check the store', error: store.configError };
      }
      return null;
    }

    function setStatus(fill, shape, text) {
      node.status(fill ? { fill, shape, text } : {});
    }

    if (!node.store) {
      node.warn('rag-indexer has no RAG store: pick one in the node configuration');
    }
    const initialProblem = storeProblem();
    if (initialProblem) {
      node.warn(initialProblem.error);
      setStatus('yellow', 'ring', initialProblem.text);
    }

    // The contract is one property: the result of the operation always replaces `msg.payload`, so
    // the next node does not need to know a private field.
    function deliver(msg, result) {
      msg.payload = result;
      node.send(msg);
    }

    async function runDelete(store, msg) {
      const ids = msg.ids;
      const filter = metadataValue(msg.filter);
      if (Array.isArray(ids) && ids.length) {
        const count = await remove(store, msg, { ids });
        return { operation: 'delete', deleted: count };
      }
      if (filter) {
        await remove(store, msg, { filter });
        return { operation: 'delete', deleted: null, filter };
      }
      throw new Error('A delete needs the ids of the chunks (msg.ids) or a metadata filter (msg.filter)');
    }

    // The document is always msg.payload, as the node help states; an object or an array is
    // turned into text so a flow can index structured content without a JSON node first.
    async function runIndex(store, msg) {
      const text = msg.payload;
      const value = typeof text === 'string' ? text : text === undefined || text === null ? '' : JSON.stringify(text);
      if (!String(value).trim()) {
        throw new Error('There is no text to index in msg.payload');
      }
      const metadata = metadataValue(await resolveTyped(RED, node, node.metadataSource, msg, msg.metadata)) || {};
      const idValue = await resolveTyped(RED, node, node.documentIdSource, msg, msg.documentId);
      const documentId = idValue === undefined || idValue === null ? undefined : String(idValue);
      const result = await addTexts(store, msg, value, metadata, {
        chunkSize: node.chunkSize,
        chunkOverlap: node.chunkOverlap,
        documentId: documentId === undefined || documentId === null ? undefined : String(documentId),
      });
      return {
        operation: 'index',
        indexed: result.indexed,
        chunks: result.chunks,
        dimensions: result.dimensions,
        ids: result.ids,
      };
    }

    node.on('input', function onInput(msg, send, done) {
      const store = storeNode();
      if (!store) {
        const error = new Error('The RAG store of this node is not available: check the node configuration');
        setStatus('red', 'ring', 'no store');
        node.error(error, msg);
        if (typeof done === 'function') {
          done(error);
        }
        return;
      }
      // A store that is not configured (no model, no dimensions, a chat model) fails here with the
      // reason on this node, so the badge and the error name what to fix instead of a raw message.
      const problem = storeProblem();
      if (problem) {
        const error = new Error(problem.error);
        setStatus('yellow', 'ring', problem.text);
        node.error(error, msg);
        if (typeof done === 'function') {
          done(error);
        }
        return;
      }
      const operation = operationOf(msg.operation || node.operation);
      setStatus('blue', 'dot', operation);
      const task = operation === 'delete' ? runDelete(store, msg) : runIndex(store, msg);
      task
        .then((result) => {
          setStatus('green', 'dot', `${result.operation}: ${result.indexed ?? result.deleted ?? 'ok'}`);
          deliver(msg, result);
          if (typeof done === 'function') {
            done();
          }
        })
        .catch((error) => {
          setStatus('red', 'ring', 'error');
          node.error(error, msg);
          if (typeof done === 'function') {
            done(error);
          }
        });
    });

    // The count of chunks in the store of this node, exposed for a test or for a small status
    // subflow. It never runs during a message, so a database hiccup cannot break the flow.
    node.ragStats = function ragStats(msg) {
      const store = storeNode();
      return store ? stats(store, msg || {}) : Promise.resolve(null);
    };

    node.on('close', function onClose(_removed, done) {
      setStatus();
      done();
    });
  }

  RED.nodes.registerType('rag-indexer', RagIndexerNode);
};

module.exports.operationOf = operationOf;
module.exports.typedOrDefault = typedOrDefault;
module.exports.metadataValue = metadataValue;
