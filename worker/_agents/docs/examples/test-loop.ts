import { runAgentLoop, stamp } from '@cubicecho/agent-core';
import { AGENT_SPEC, resolveAgentSpec } from '@cubicecho/agent-core/spec';
import { executeRun, type RunAssignment, type RunPorts, TOOL_ORIGIN_LOCAL } from '@cubicecho/agent-router-worker';

// The address an assignment's model calls carry. Nothing answers it: `modelFetch` does.
const MODELS_BASE_URL = 'http://models.ai-router.invalid/v1';

const assignment: RunAssignment = {
  runId: 'run-1',
  config: resolveAgentSpec([{ spec: AGENT_SPEC, endpoint: { baseUrl: MODELS_BASE_URL }, model: { model: 'fake/m1' } }]),
  prompt: [],
  messages: [{ role: 'user', content: 'What is in the work root?' }],
  loaded: [],
  tools: [{ type: 'function', function: { name: 'files__list_directory', parameters: { type: 'object' } } }],
  catalog: [
    { id: 'files', label: 'files', tools: [{ name: 'files__list_directory', description: 'Lists a folder.' }] },
  ],
  targets: { files__list_directory: { origin: TOOL_ORIGIN_LOCAL, server: 'files', tool: 'list_directory' } },
  appTools: [],
};

/** One streamed chat completion that says `text`. */
const streamed = (text: string): Response => {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  const lines = chunks.map(
    (chunk) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', ...chunk })}`,
  );
  return new Response(`${lines.join('\n\n')}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
};

let seq = 0;
const ports: RunPorts = {
  modelFetch: async (url) =>
    String(url).endsWith('/chat/completions') ? streamed('Nothing yet.') : new Response('not found', { status: 404 }),
  callRouterTool: async (server, tool) => `${server} has no ${tool} here`,
  callLocalTool: async () => '[FILE] notes.txt',
  publish: (event) => {
    seq += 1;
    return stamp(event, assignment.runId, seq, Date.now());
  },
  signal: new AbortController().signal,
};

const outcome = await executeRun(assignment, ports, { runAgentLoop });
if (outcome.ok === false) {
  throw new Error(outcome.error);
}
console.log(outcome.finishReason, outcome.messages.at(-1)?.content);
