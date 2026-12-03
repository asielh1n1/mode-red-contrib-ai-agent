'use strict';

const { registry, bindInstance, toolNameFrom, TOOL_NAME_PATTERN } = require('./registry');
const { search } = require('./rag-backend');

// The tool an agent calls to consult a knowledge base. It is wired to the agent's tool-calls
// output, like any other tool, but it has no flow to run: the search is answered in place, so a
// Tool Return node is not needed.
//
// The call arrives as a regular Tool node message (`_execute`), exactly like the MCP client tool,
// and the chunks are returned as text for the model. The raw hits are also kept in the message so
// `msg.payload` still has the score and metadata when the node is run by hand.

const STATUS_HOLD_MS = 1500;

// The schema of the call is the same for every RAG tool: one query, and an optional number of
// chunks. The model does not need to know the store to use it.
function parametersOf() {
  return {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'The question or keywords to look up in the knowledge base.',
      },
      topK: {
        type: 'integer',
        description: 'How many passages to return. Defaults to the node configuration.',
      },
    },
    required: ['query'],
  };
}

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

// What the model reads: the passages, numbered, with their source when the metadata has one.
// A passage without a source is still useful, so the label is optional.
function hitsToText(hits, maxChars) {
  if (!hits.length) {
    return 'No matching passages were found in the knowledge base.';
  }
  const parts = [];
  let used = 0;
  for (let index = 0; index < hits.length; index += 1) {
    const hit = hits[index];
    const source = hit.metadata && hit.metadata.source ? ` (${hit.metadata.source})` : '';
    const block = `[${index + 1}]${source}\n${hit.text}`;
    if (maxChars && used + block.length > maxChars && parts.length) {
      break;
    }
    parts.push(block);
    used += block.length;
  }
  return parts.join('\n\n');
}

module.exports = function registerRagTool(RED) {
  function RagToolNode(config) {
    RED.nodes.createNode(this, config);
    bindInstance(this, RED);
    const node = this;

    node.name = String(config.name || '').trim();
    node.store = config.store || '';
    node.description =
      String(config.description || '').trim() ||
      'Search the knowledge base and return the passages that answer a question.';
    node.topK = numberOr(config.topK, 4);
    node.minScore = Number.isFinite(Number(config.minScore)) ? Number(config.minScore) : 0;
    node.toolName = toolNameFrom(String(config.toolName || config.name || '').trim(), 'rag');

    let statusTimer = null;

    function setStatus(fill, shape, text) {
      node.status(fill ? { fill, shape, text } : {});
    }

    function flashStatus(fill, shape, text) {
      if (statusTimer) {
        clearTimeout(statusTimer);
      }
      setStatus(fill, shape, text);
      statusTimer = setTimeout(() => {
        statusTimer = null;
        setStatus();
      }, STATUS_HOLD_MS);
    }

    if (!node.store) {
      node.warn('tool-rag has no RAG store: pick one in the node configuration');
    }
    if (!TOOL_NAME_PATTERN.test(node.toolName)) {
      node.warn(`Tool name "${node.toolName}" cannot be exposed to the model`);
    }

    // Registered like a Tool node, so the agent that this node is wired to announces it. The
    // parameters are fixed by this node, not edited: the query is the only thing the model sends.
    node.parameters = parametersOf();
    registry.register(node);

    const storeNode = () => (node.store ? RED.nodes.getNode(node.store) : null);

    function queryOf(input) {
      if (!input || typeof input !== 'object') {
        return String(input || '').trim();
      }
      return String(input.query ?? input.q ?? input.question ?? '').trim();
    }

    // Answers a tool call in place: there is no flow behind this node, so the result is the value
    // the engine receives. A missing store or a bad store configuration is an error the agent
    // sees as the tool result, exactly like a failing Tool Return.
    node._execute = async function execute(_toolName, input) {
      const store = storeNode();
      if (!store) {
        throw new Error('The RAG store of this tool is not available: check the node configuration');
      }
      // The configuration problem is visible here too: a config node's own status never reaches
      // the palette, so the node the user sees says what to fix.
      if (store.configured === false && store.configError) {
        setStatus('yellow', 'ring', 'check the store');
        node.warn(store.configError);
        return `The knowledge base is not configured: ${store.configError}`;
      }
      const query = queryOf(input);
      if (!query) {
        return 'The tool was called without a query: send the question to look up.';
      }
      flashStatus('blue', 'dot', 'searching');
      try {
        const hits = await search(store, {}, query, {
          topK: Math.round(numberOr(input && input.topK, node.topK)),
          minScore: node.minScore,
        });
        flashStatus('green', 'dot', `${hits.length} hit(s)`);
        return hitsToText(hits, 0);
      } catch (error) {
        // An unreachable database is not a conversation: it is reported to the model so it can
        // tell the user, and to the editor so the node is visibly red.
        flashStatus('red', 'ring', 'error');
        node.warn(error.message);
        return `The knowledge base could not be searched: ${error.message}`;
      }
    };

    // Running the node by hand (without a tool call) performs the same search with the query in
    // the message, so the knowledge base can be tried from the editor.
    node.on('input', function onInput(msg, _send, done) {
      if (typeof done === 'function') {
        done();
      }
    });

    node.on('close', function onClose(removed, done) {
      if (statusTimer) {
        clearTimeout(statusTimer);
        statusTimer = null;
      }
      setStatus();
      if (removed) {
        registry.unregister(node.id);
      }
      done();
    });
  }

  RED.nodes.registerType('tool-rag', RagToolNode);
};

module.exports.parametersOf = parametersOf;
module.exports.hitsToText = hitsToText;
