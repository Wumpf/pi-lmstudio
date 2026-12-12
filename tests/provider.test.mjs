import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createProvider, describe, mapModels, request, resolveServers, thinking } from '../extensions/pi-lmstudio/provider.ts';

const gguf = {
  type: 'llm', key: 'org/a', display_name: 'Local', format: 'gguf', quantization: { name: 'Q4_K_M' },
  max_context_length: 131072, loaded_instances: [], capabilities: { vision: true },
};
const mlx = {
  type: 'llm', key: 'org/b', format: 'mlx', selected_variant: 'org/b@4bit', max_context_length: 65536,
  loaded_instances: [{ id: 'custom', config: { context_length: 8192 } }, { id: 'org/b', config: { context_length: 32768 } }],
  capabilities: { trained_for_tool_use: true, reasoning: { allowed_options: ['off', 'on'], default: 'on' } },
};
const noTools = { ...gguf, key: 'org/c', capabilities: { trained_for_tool_use: false } };
const [server] = resolveServers({});

test('single, multi, alias, URL normalization, duplicate names and env auth', t => {
  t.mock.method(console, 'error', () => {});
  process.env.LMS_TEST_KEY = 'secret';
  t.after(() => delete process.env.LMS_TEST_KEY);
  assert.equal(server.providerName, 'lmstudio');
  assert.equal(server.url, 'http://127.0.0.1:1234');
  const servers = resolveServers({ url: 'http://ignored', urls: [
    { name: 'desktop', url: 'http://old' }, { name: 'desktop', url: 'http://desktop/' },
    { name: 'mac', providerId: 'lmstudio-auto', url: 'https://mac/prefix/', token: '$LMS_TEST_KEY' },
    { name: 'bad', url: '$LMS_UNSET_TEST' }, { name: 'bad-token', url: 'http://host', token: '$LMS_UNSET_TEST' },
  ] });
  assert.deepEqual(servers.map(s => [s.providerName, s.url, s.token]), [
    ['lmstudio/desktop', 'http://desktop', undefined], ['lmstudio-auto', 'https://mac/prefix', 'secret'],
  ]);
});

test('GGUF and MLX descriptions, real context, tool tri-state and bounded output', () => {
  const [a, b, hidden] = mapModels([gguf, mlx, noTools], server);
  assert.equal(hidden, undefined);
  assert.deepEqual(a.input, ['text', 'image']);
  assert.equal(a.name, 'Local · Q4_K_M [unloaded]');
  assert.match(describe(gguf, true).name, /disk.*GGUF.*Q4_K_M.*vision.*131072/);
  assert.equal(a.maxTokens, 32768);
  assert.equal(b.id, mlx.key);
  assert.equal(b.name, 'org/b · 4bit [loaded]');
  assert.match(describe(mlx, true).name, /loaded ×2.*MLX.*4bit.*32768\/65536/);
  assert.equal(b.contextWindow, 32768);
  assert.equal(b.maxTokens, 16384);
  const all = mapModels([gguf, mlx, noTools], { ...server, showAll: true });
  assert.equal(all.length, 3);
  assert.equal(all[0].name, a.name);
  assert.match(describe(gguf, true).name, /tools \?/);
  assert.match(describe(mlx, true).name, / · tools · /);
  assert.match(describe(noTools, true).name, /no tools/);
  assert.equal(mapModels([{ ...gguf, max_context_length: 2048 }], server)[0].maxTokens, 1024);
});

function reasoning(options, preferred) {
  return { ...gguf, capabilities: { reasoning: { allowed_options: options, default: preferred } } };
}

test('only advertised Pi levels; default translation, no fixed or missing controls', () => {
  for (const options of [undefined, [], ['on'], ['high'], ['off'], ['low', 'unsupported']]) {
    assert.equal(thinking(reasoning(options)), undefined);
  }
  assert.equal(thinking(gguf), undefined);
  assert.equal(thinking(mlx, false), undefined);
  assert.deepEqual(thinking(mlx), { defaultLevel: 'medium', levels: {
    off: 'none', minimal: null, low: null, medium: 'medium', high: null, xhigh: null, max: null,
  } });
  const graded = thinking(reasoning(['low', 'high'], 'high'));
  assert.equal(graded.levels.off, null);
  assert.equal(graded.levels.medium, null);
  assert.equal(graded.defaultLevel, 'high');
  assert.equal(thinking(reasoning(['off', 'low'], 'high')).defaultLevel, undefined);
});

test('parallel discovery is GET only, non-LLMs excluded, startup offline, reconnect and config removal', async t => {
  const providers = new Map(), events = {}, commands = {};
  const pi = { registerProvider: (id, value) => providers.set(id, value), unregisterProvider: id => providers.delete(id),
    on: (id, cb) => events[id] = cb, registerCommand: (id, cmd) => commands[id] = cmd };
  let servers = resolveServers({ urls: [{ name: 'a', url: 'https://desktop', token: 'abc' }, { name: 'b', url: 'http://mac' }] });
  let offline = true;
  const calls = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (url === 'https://desktop/api/v1/models') {
      assert.equal(options.headers.Authorization, 'Bearer abc');
      if (offline) return new Response(null, { status: 401 });
    } else assert.equal(options.headers.Authorization, undefined);
    return Response.json({ models: [gguf, { type: 'embedding', key: 'embed' }, mlx, noTools] });
  });
  const refresh = createProvider(pi, () => servers);
  assert.match((await refresh())[0].error, /401/);
  assert.equal(providers.size, 1);
  offline = false;
  await events.agent_start();
  await events.message_end({ message: { role: 'user' } });
  assert.equal(calls.mock.callCount(), 2);
  await events.message_end({ message: { role: 'assistant' } });
  await events.message_end({ message: { role: 'assistant' } });
  await events.agent_end();
  assert.equal(calls.mock.callCount(), 4);
  const config = providers.get('lmstudio/a');
  assert.equal(config.apiKey, 'abc');
  assert.equal(config.authHeader, true);
  assert.equal(config.baseUrl, 'https://desktop/v1/');
  assert.equal(config.api, 'openai-completions');
  assert.deepEqual(config.models.map(m => m.id), ['org/b', 'org/a']);
  servers = servers.slice(0, 1);
  offline = true;
  await commands['lmstudio-refresh'].handler('', { ui: { notify() {} } });
  assert.equal(providers.size, 0);
  assert.equal(calls.mock.callCount(), 5);
});

test('timeout and bad JSON do not leak response text', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('secret broken json'));
  await assert.rejects(request(server), /Invalid LM Studio JSON response/);
  mock.mock.mockImplementation(async (_, { signal }) => {
    await new Promise(resolve => setTimeout(resolve, 10));
    signal.throwIfAborted();
  });
  await assert.rejects(request(server, '', undefined, 1), /timed out/);
});

// Optional integration with the installed Pi adapter. Only the transport is mocked.
const dist = process.env.PI_AI_DIST;
test('Pi Chat Completions wire format and SSE tool call', { skip: !dist }, async () => {
  const { streamSimple } = await import(pathToFileURL(join(dist, 'api/openai-completions.js')));
  const { getSupportedThinkingLevels } = await import(pathToFileURL(join(dist, 'models.js')));
  const context = { messages: [
    { role: 'system', content: 'Test', timestamp: 0, toolsAdded: [{ name: 'example', description: 'test', parameters: { type: 'object', properties: {} } }] },
    { role: 'user', content: 'test', timestamp: 1 },
  ] };
  for (const [source, level, expected] of [[mlx, 'off', 'none'], [mlx, 'medium', 'medium'],
    [reasoning(['low', 'high']), 'high', 'high'], [reasoning(['on']), 'off', undefined], [gguf, 'off', undefined]]) {
    const model = { ...mapModels([source], server)[0], api: 'openai-completions', provider: 'lmstudio', baseUrl: 'https://mock.invalid/v1/' };
    if (source === mlx) assert.deepEqual(getSupportedThinkingLevels(model), ['off', 'medium']);
    let payload;
    const result = await streamSimple(model, context, { apiKey: 'mock', reasoning: level, fetch: async (url, init) => {
      assert.equal(String(url), 'https://mock.invalid/v1/chat/completions');
      payload = JSON.parse(init.body);
      const call = { index: 0, id: 'call', type: 'function', function: { name: 'example', arguments: '{}' } };
      const chunk = { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    } }).result();
    assert.equal(result.stopReason, 'toolUse', result.errorMessage);
    assert.equal(result.content[0].name, 'example');
    assert.equal(payload.stream, true);
    assert.equal(payload.tools[0].function.name, 'example');
    assert.ok(payload.max_tokens > 4096 && payload.max_tokens <= model.maxTokens);
    assert.equal(payload.max_completion_tokens, undefined);
    assert.equal(payload.reasoning_effort, expected);
    assert.equal(payload.reasoning, undefined);
  }
});
