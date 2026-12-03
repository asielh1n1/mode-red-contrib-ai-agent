'use strict';

const { evaluateTyped } = require('./typed-value');
const {
  STORE_KINDS,
  storeKindOf,
  EMBEDDING_PROVIDERS,
  EMBEDDING_PROVIDER_ORDER,
  embeddingSettings,
  embeddingSettingsFromModel,
  modelLabel,
  probeEmbedding,
  closeStore,
  stats,
} = require('./rag-backend');

// A RAG store is a configuration node: it owns the connection and the table the chunks live in,
// and points at a model node of type `embedding` for the vectors. The model is configured once,
// in the model node, next to the chat models that the agents use: the key and the provider are
// not duplicated here.
class RagConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RagConfigError';
  }
}

function storeLabel(node) {
  return storeKindOf(node) === 'postgres' ? 'Postgres (pgvector)' : 'in-memory';
}

function databaseUrlOf(node) {
  return String(node.resolvedDatabaseUrl || node.databaseUrl || '').trim();
}

// An embedding model is a `model` node whose type is embedding. The node is resolved at run time
// so a redeploy picks up the current values, exactly like the agent resolves its own model.
function embeddingModelNode(RED, node) {
  const id = node && node.embeddingModel ? String(node.embeddingModel) : '';
  if (!id) {
    return null;
  }
  return RED.nodes.getNode(id) || null;
}

// A config node can be validated without being deployed: the editor posts the values on screen,
// so a broken URL is reported before the flow is saved.
function validate(node, model = node && node.modelNode) {
  const kind = storeKindOf(node);
  if (kind === 'postgres' && !databaseUrlOf(node)) {
    throw new RagConfigError('The PostgreSQL connection string is empty');
  }
  if (!model) {
    throw new RagConfigError('Choose an embedding model: create an ai-agent-model node with the type Embedding and pick it here');
  }
  let settings = embeddingSettingsFromModel(model);
  
  if (!settings.model) {
    throw new RagConfigError(`The embedding model node "${modelLabel(model)}" has no model name: open it and type or list one`);
  }
  if (!node.embeddingDimensions) {
    throw new RagConfigError(
      `Set the dimensions in the embedding "${modelLabel(model)}": open it, choose Model type Embedding and press Measure dimensions, or type the vector size`,
    );
  }
  settings.dimensions = node.embeddingDimensions
  return settings;
}

// A provider error is useful as it is, except for the network ones: `fetch failed` does not tell
// a user that their Ollama server is not running. The address is repeated so the fix is obvious.
function explainEmbeddingError(error, settings) {
  const message = error && error.message ? String(error.message) : String(error);
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|socket hang up/i.test(message)) {
    return `Could not reach ${settings.label} at ${settings.baseUrl}: is the server running? (${message})`;
  }
  return message;
}

function statusOf(node, model) {  let settings;
  let error = null;
  try {
    settings = validate(node, model);
  } catch (failure) {
    error = failure.message;
    settings = model ? embeddingSettingsFromModel(model) : embeddingSettings(node);
  }
  return {
    kind: storeKindOf(node),
    label: storeLabel(node),
    configured: !error,
    error,
    modelId: node?.embeddingModel || '',
    modelName: settings.model || '',
    provider: settings.provider,
    providerLabel: settings.label,
    model: settings.model,
    dimensions: settings.dimensions || null,
    apiKeyConfigured: Boolean(settings.apiKey),
    keyType: settings.keyType,
    keyName: settings.keyName,
    table: storeKindOf(node) === 'postgres' ? String(node.tableName || 'ai_agents_rag') : null,
    collection: String(node.collectionName || 'default'),
  };
}

module.exports = function registerRagStore(RED) {
  function RagStoreNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.ragKind = storeKindOf({ ragKind: config.ragKind });
    node.databaseUrl = config.databaseUrl || '';
    node.databaseUrlType = config.databaseUrlType || 'str';
    node.databasePassword = node.credentials?.databasePassword || '';
    node.databaseSchema = String(config.databaseSchema || '').trim() || 'public';
    node.tableName = String(config.tableName || '').trim() || 'ai_agents_rag';
    node.collectionName = String(config.collectionName || '').trim() || 'default';
    // The vectors come from a model node of type embedding. Its provider, endpoint and key live
    // there, next to the chat models the agents use, so nothing is configured twice.
    node.embeddingModel = String(config.embeddingModel || '').trim();
    node.modelNode = embeddingModelNode(RED, node);
    this.embeddingDimensions = config.embeddingDimensions;

    let error = null;
    try {
      validate(node, node.modelNode);
    } catch (failure) {
      error = failure.message;
      node.warn(failure.message);
    }
    // Kept on the node so the flow nodes that use it (rag indexer, tool rag) can show the problem
    // where the user sees it: a config node's own status is never visible in the palette.
    node.configError = error;
    node.configured = !error;

    node.status(
      error
        ? { fill: 'yellow', shape: 'ring', text: 'check the configuration' }
        : { fill: storeKindOf(node) === 'postgres' ? 'blue' : 'grey', shape: 'dot', text: storeLabel(node) },
    );

    // The embedding model node is a separate config node: when it changes, the connection built
    // from it (its client and dimensions) must not be reused.
    node.on('close', function onClose(removed, done) {
      if (!removed) {
        // A redeploy keeps the connection: the next instance reuses it through the store cache,
        // exactly like the memory node keeps its in-memory conversations.
        done();
        return;
      }
      closeStore(node)
        .catch(() => {})
        .finally(() => done());
    });
  }

  RED.nodes.registerType('rag-store', RagStoreNode, {
    credentials: {
      databasePassword: { type: 'password' },
    },
  });

  // The storage kinds, and the providers that can build vectors, so the RAG dialog describes what
  // the model node offers instead of shipping a list of its own.
  RED.httpAdmin.get('/ai-agents/rag/catalog', RED.auth.needsPermission('flows.read'), (req, res) => {
    res.json({ storeKinds: STORE_KINDS, embeddingProviders: EMBEDDING_PROVIDER_ORDER });
  });

  RED.httpAdmin.get('/ai-agents/rag/status/:id', RED.auth.needsPermission('flows.read'), (req, res) => {
    const storeNode = RED.nodes.getNode(req.params.id);
    if (!storeNode) {
      res.status(404).json({ error: 'RAG store not found' });
      return;
    }
    res.json(statusOf(storeNode, embeddingModelNode(RED, storeNode)));
  });

  // The dialog posts what is on screen, so an unsaved edit is what gets tested. Nothing is
  // stored: the check reads one real embedding (which proves the key, the model and the
  // dimensions) and, for Postgres, opens its own connection, creates the table when missing and
  // counts the chunks already indexed, then closes. The connection URL typed in the dialog is
  // evaluated here, because the editor cannot resolve a flow/env typed value on its own.
  RED.httpAdmin.post('/ai-agents/rag/check/:id?', RED.auth.needsPermission('flows.read'), async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const id = req.params && req.params.id ? req.params.id : null;
    // An id of a node that is not deployed yet (a new configuration, or a flow not deployed since
    // the node was created) is not an error: the dialog is testing what is on screen, so only the
    // values posted are used. This is why "Test & setup" also works before the first deploy.
    const deployed = id ? RED.nodes.getNode(id) : null;
    
    const candidate = candidateFrom(body, deployed);
    // The embedding model is a model node selected in the dialog, so it is not in `candidate`.
    const model = candidate.embeddingModel ? RED.nodes.getNode(candidate.embeddingModel) : null;
    // The check is never memoised: it opens its own connection and closes it below. Without an
    // id the backend never caches the store, so the deployed connection is not disturbed.
    candidate.id = null;
    candidate.modelNode = model;
    try {
      candidate.resolvedDatabaseUrl = await evaluateTyped(
        RED,
        deployed || { id: null },
        candidate.databaseUrl,
        candidate.databaseUrlType,
        {},
      );
      const settings = validate(candidate, model);
      const sample = await probeEmbedding(settings);
      const info = await stats(candidate, {});
      
      res.json({
        ok: true,
        kind: info.kind,
        documents: info.documents,
        model: settings.model,
        dimensions: sample.dimensions || settings.dimensions,
        label: storeLabel(candidate),
      });
    } catch (error) {
      res.json({ ok: false, error: explainEmbeddingError(error, candidate.modelNode ? embeddingSettingsFromModel(candidate.modelNode) : { label: 'the provider', baseUrl: '' }) });
    } finally {
      await closeStore(candidate).catch(() => {});
    }
  });
};

// Values typed in the dialog win over the saved ones, so a test reflects the edit in progress. A
// credential left empty keeps the stored one, as Node-RED does not send passwords back.
const DIALOG_FIELDS = [
  'ragKind',
  'databaseUrl',
  'databaseUrlType',
  'databaseSchema',
  'tableName',
  'collectionName',
  'embeddingModel',
  'embeddingDimensions'
];

function candidateFrom(source, deployed) {  
  const result = {};
  for (const field of DIALOG_FIELDS) {
    const value = source[field];
    result[field] = value === undefined || value === null || value === '' ? deployed?.[field] : value;
  }
  // A dialog only shows a few fields per storage kind. The connection settings of the other kind
  // are not on screen, so a test must not lose them: the saved node is the fallback.
  result.ragKind = source.ragKind || deployed?.ragKind || 'memory';
  result.databaseUrlType = source.databaseUrlType || deployed?.databaseUrlType || 'str';
  result.databasePassword = source.databasePassword || deployed?.databasePassword || '';
  result.embeddingDimensions = source.embeddingDimensions || deployed?.embeddingDimensions || '';
  // `credentials` is what rag-backend reads for the database secret.
  result.credentials = {
    databasePassword: result.databasePassword,
  };
  return result;
}

module.exports.STORE_KINDS = STORE_KINDS;
module.exports.statusOf = statusOf;
module.exports.validate = validate;
module.exports.candidateFrom = candidateFrom;
