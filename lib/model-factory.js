'use strict';

const path = require('node:path');

const MODULE_ROOT = path.join(__dirname, '..');
const catalog = require('./catalog');

// Provider-neutral entry point. Adding a provider means adding its catalog entry and one case
// here; the Agent node and the model config node keep their contracts.
// Tests may set module.exports.createModel.factory to script model turns offline. The default
// implementation is factory(require(pkg), options), which keeps the provider package lazily
// loaded.
function createModel(config) {
  if (typeof createModel.factory === 'function') {
    return createModel.factory(config);
  }
  const provider = config?.provider || '';
  const entry = catalog[provider];
  if (!entry) {
    throw new Error(provider ? `Unsupported model provider: ${provider}` : 'No model provider selected');
  }
  // A local server (Ollama) needs no key; every hosted provider does.
  if (!config.apiKey && !entry.apiKeyOptional) {
    throw new Error(`${entry.label} API key is not configured`);
  }
  const model = String(config.model || '').trim();
  if (!model) {
    throw new Error(`${entry.label} model name is not configured`);
  }
  // Ollama speaks its own protocol (`baseUrl`); the others use the OpenAI-style `configuration`.
  const isOllama = provider === 'ollama';
  const options = {
    model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    timeout: config.timeout,
  };
  if (config.apiKey) {
    options.apiKey = config.apiKey;
  }
  if (config.baseUrl) {
    if (isOllama) {
      options.baseUrl = config.baseUrl;
    } else {
      options.configuration = { baseURL: config.baseUrl };
    }
  }
  // The effort level is provider-specific; the catalog owns that mapping.
  if (config.reasoningEffort && typeof entry.effort?.apply === 'function') {
    entry.effort.apply(options, config.reasoningEffort);
  }
  // Resolved lazily so Node-RED starts, and unrelated flows keep working, even when the
  // LLM stack cannot load.
  const packagePath = require.resolve(entry.packageName, { paths: [MODULE_ROOT] });
  return new (require(packagePath)[entry.chatClassExport])(options);
}

// An embedding client for a provider. The same config (key, model, endpoint) that the chat side
// uses, so a RAG store points at a model node and never repeats a provider configuration.
function createEmbeddings(config) {
  const provider = config?.provider || '';
  const entry =  catalog[provider]
  
  if (!entry) {
    throw new Error(provider ? `${provider} does not build embeddings` : 'No embedding provider selected');
  }
  if (!config.apiKey && !entry.apiKeyOptional) {
    throw new Error(`${entry.label} embedding API key is not configured`);
  }
  const model = String(config.model || '').trim();
  if (!model) {
    throw new Error(`${entry.label} embedding model name is not configured`);
  }
  if (!entry.embeddingClassExport) {
    throw new Error('This provider does not support embedding models.');
  }
  // No size means "the model's own default", which is what the dimension probe asks for so the
  // answer is the real vector length. A store always sends a size, so its column matches.
  const dimensions = Number(config.dimensions) > 0 ? Number(config.dimensions) : undefined;
  const options = { model };
  if (config.apiKey) {
    options.apiKey = config.apiKey;
  }
  if (provider === 'ollama') {
    if (config.baseUrl) {
      options.baseUrl = config.baseUrl;
    }
  } else if (provider === 'google') {
    if (config.baseUrl) {
      options.baseUrl = config.baseUrl;
    }
    if (dimensions) {
      options.outputDimensionality = dimensions;
    }
  } else {
    if (config.baseUrl) {
      options.configuration = { baseURL: config.baseUrl };
    }
    if (dimensions) {
      options.dimensions = dimensions;
    }
  }
  const packagePath = require.resolve(entry.packageName, { paths: [MODULE_ROOT] });
  return new (require(packagePath)[entry.embeddingClassExport])(options);
}

module.exports = { createModel, createEmbeddings, catalog };








