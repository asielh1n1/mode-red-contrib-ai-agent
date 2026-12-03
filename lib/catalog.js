'use strict';

// Provider presets. Adding a provider means adding an entry here plus its runtime package in
// package.json; the Agent node itself stays provider-neutral.
//
// No model names are listed on purpose: providers add and retire models constantly, so the
// user types the exact name (or asks the provider API for its catalog) and the error from the
// provider is the only validation. What stays here is the mechanics: package, class, endpoint
// and how a reasoning effort is expressed. Nothing here names a default provider, model or
// environment variable: the flow decides those.

// How a provider maps a generic effort level onto its own option. `apply(options, level)` adds
// the provider-specific fields to the LangChain constructor options.
//
// The effort travels in `modelKwargs`, which LangChain merges into the request body. A top-level
// option such as `reasoning` is dropped by the chat-completions client, so the field would appear
// to work and never reach the API.
const effort = {
  // OpenAI: `reasoning_effort` ("minimal" | "low" | "medium" | "high").
  openai: {
    levels: ['none', 'low', 'medium', 'high'],
    apply(options, level) {
      // OpenAI has no "none": the lowest setting is "minimal".
      options.modelKwargs = {
        ...(options.modelKwargs || {}),
        reasoning_effort: level === 'none' ? 'minimal' : level,
      };
    },
  },
  // Anthropic: `outputConfig.effort` ("low" | "medium" | "high" | "xhigh" | "max").
  anthropic: {
    levels: ['low', 'medium', 'high', 'max'],
    apply(options, level) {
      options.outputConfig = { ...(options.outputConfig || {}), effort: level };
    },
  },
  // Gemini: `thinkingConfig.thinkingLevel` ("low" | "medium" | "high"); 0 tokens disables it.
  google: {
    levels: ['none', 'low', 'medium', 'high'],
    apply(options, level) {
      options.thinkingConfig =
        level === 'none'
          ? { thinkingBudget: 0 }
          : { thinkingLevel: level.toUpperCase(), includeThoughts: false };
    },
  },
  // DeepSeek: the API accepts "none", "low", "high" and "max" (it maps "minimal" to "low" and
  // "medium" / "xhigh" to "high"). "none" disables thinking mode; there is no "auto".
  deepseek: {
    levels: ['none', 'low', 'high', 'max'],
    apply(options, level) {
      options.modelKwargs = { ...(options.modelKwargs || {}), reasoning_effort: level };
    },
  },
  // Ollama: the thinking level is a constructor field (`think`, or `reasoningEffort` in recent
  // versions), not a request field. It is passed as-is; an old server ignores a model without it.
  ollama: {
    levels: ['auto', 'none', 'low', 'medium', 'high'],
    apply(options, level) {
      if (level === 'auto') {
        return;
      }
      options.think = level === 'none' ? false : level;
    },
  },
};

const deepseek = {
  id: 'deepseek',
  label: 'DeepSeek',
  packageName: '@langchain/deepseek',
  chatClassExport: 'ChatDeepSeek',
  embeddingClassExport: '',
  effort: effort.deepseek,
  defaults: { baseUrl: 'https://api.deepseek.com' },
  // Used to list the catalog from the editor: an OpenAI-compatible endpoint.
  models: { kind: 'openai', path: '/models' },
};

const openai = {
  id: 'openai',
  label: 'OpenAI',
  packageName: '@langchain/openai',
  chatClassExport: 'ChatOpenAI',
  embeddingClassExport: 'OpenAIEmbeddings',
  effort: effort.openai,
  defaults: { baseUrl: 'https://api.openai.com/v1' },
  models: { kind: 'openai', path: '/models' },
};

const anthropic = {
  id: 'anthropic',
  label: 'Anthropic',
  packageName: '@langchain/anthropic',
  chatClassExport: 'ChatAnthropic',
  embeddingClassExport: '',
  effort: effort.anthropic,
  defaults: { baseUrl: 'https://api.anthropic.com' },
  models: { kind: 'anthropic', path: '/v1/models' },
};

const google = {
  id: 'google',
  label: 'Google Gemini',
  packageName: '@langchain/google-genai',
  chatClassExport: 'ChatGoogleGenerativeAI',
  embeddingClassExport: 'GoogleGenerativeAIEmbeddings',
  effort: effort.google,
  defaults: { baseUrl: 'https://generativelanguage.googleapis.com' },
  models: { kind: 'google', path: '/v1beta/models' },
};

// OpenRouter speaks the OpenAI protocol, so it reuses the OpenAI client with another endpoint.
const openrouter = {
  id: 'openrouter',
  label: 'OpenRouter',
  packageName: '@langchain/openai',
  chatClassExport: 'ChatOpenAI',
  embeddingClassExport: '',
  effort: effort.openai,
  defaults: { baseUrl: 'https://openrouter.ai/api/v1' },
  models: { kind: 'openai', path: '/models' },
};

// Ollama runs locally (or on a server you own) and speaks its own protocol. It has no API key,
// so the user types the URL of their instance; the model catalog comes from that server, which is
// the only source of truth for the models it has pulled.
const ollama = {
  id: 'ollama',
  label: 'Ollama',
  packageName: '@langchain/ollama',
  chatClassExport: 'ChatOllama',
  embeddingClassExport: 'OllamaEmbeddings',
  effort: effort.ollama,
  defaults: { baseUrl: 'http://127.0.0.1:11434' },
  models: { kind: 'ollama', path: '/api/tags' },
  // Local servers do not authenticate; a key is optional and only sent when the user provides one.
  apiKeyOptional: true,
};

module.exports = { deepseek, openai, anthropic, google, openrouter, ollama };

// Providers in the order the editor lists them; the first one is preselected for a brand-new
// model node. None of them is special to the runtime.
const PROVIDER_ORDER = ['openai', 'anthropic', 'google', 'deepseek', 'openrouter', 'ollama'];

module.exports.PROVIDER_ORDER = PROVIDER_ORDER;
module.exports.defaultProvider = function defaultProvider() {
  return PROVIDER_ORDER[0];
};
