import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { local, registerControls } from '../extensions/pi-lmstudio/controls.ts';

const server = { providerName: 'lmstudio', url: 'http://127.0.0.1:1234', token: 'test',
  presets: { 'org/a': { contextLength: 16384, ttlSeconds: 240 } } };
const remote = { ...server, providerName: 'lmstudio/mac', url: 'https://mac.example' };
const model = { type: 'llm', key: 'org/a', max_context_length: 32768, loaded_instances: [],
  capabilities: { reasoning: { allowed_options: ['off', 'on'], default: 'on' } } };
const loaded = { ...model, loaded_instances: [{ id: 'one' }, { id: 'two', config: { context_length: 8192 } }] };

function setup(t) {
  const commands = [], requests = [], notices = [], switches = [], menus = [];
  const exec = t.mock.method(childProcess, 'execFile', (file, args, opts, callback) => {
    commands.push([file, ...args]);
    callback(null, 'done', '');
    return {};
  });
  syncBuiltinESMExports();
  t.after(() => { exec.mock.restore(); syncBuiltinESMExports(); });
  let current = model;
  let fail = false;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push({ url, ...opts, body: opts.body && JSON.parse(opts.body) });
    if (url.startsWith('https://huggingface.co/api/models?')) return Response.json([{ id: 'org/repo' }]);
    if (url.endsWith('/models')) return Response.json({ models: [current] });
    if (fail) return new Response('sensitive', { status: 409 });
    return Response.json({ instance_id: 'two', status: 'downloading', job_id: 'job_1' });
  });
  async function run(answers, { endpoint = server, version = '1.10.0', item = model, refused = false,
    actual = item, conflict = false, multi = false } = {}) {
    current = actual;
    fail = conflict;
    let cmd;
    const pi = {
      registerCommand(name, value) { assert.equal(name, 'lms'); cmd = value; },
      async setModel(target) { switches.push(target.id); return true; },
      setThinkingLevel(value) { switches.push(value); },
    };
    const ui = { notify: (message, type) => notices.push([message, type]),
      async select(_, options) {
        menus.push(options);
        const answer = answers.shift();
        return typeof answer === 'number' ? options[answer] : options.find(option => option === answer);
      },
      async input() { return answers.shift(); }, async confirm() { return answers.shift(); },
    };
    registerControls(pi, async () => [ ...(multi ? [{ server, models: [] }] : []),
      { server: endpoint, models: refused ? [] : [item], refused, error: refused ? 'offline' : undefined } ], version);
    await cmd.handler('', { hasUI: true, isIdle: () => true, ui,
      modelRegistry: { find: (_, id) => ({ id, baseUrl: `${endpoint.url}/v1/` }) } });
  }
  return { run, commands, requests, notices, switches, menus };
}

test('only explicit switch uses session APIs; reject legacy or unknown Pi', async t => {
  const { run, switches, commands, requests, notices } = setup(t);
  await run([0, 'Status']);
  for (const version of ['0.67.68', 'dev']) await run([0, 'Switch session'], { version });
  assert.deepEqual(switches, []);
  assert.match(notices.at(-1)[0], /requires Pi/);
  await run([0, 'Switch session']);
  assert.deepEqual(switches, ['org/a', 'medium']);
  assert.deepEqual([commands, requests], [[], []]);
});

test('cancelled, invalid or stale loads never POST; preset does not silently enable TTL', async t => {
  const { run, commands, requests, notices } = setup(t);
  await run([0, 'Load', '', false]);
  await run([0, 'Load', '90000', true]);
  assert.match(notices.at(-1)[0], /Invalid context/);
  await run([0, 'Load', '', true], { actual: loaded });
  assert.equal(requests.filter(r => r.method === 'POST').length, 0);
  await run([0, 'Load', '', true]);
  const last = requests.at(-1);
  assert.equal(last.url, `${server.url}/api/v1/models/load`);
  assert.equal(last.headers.Authorization, 'Bearer test');
  assert.deepEqual(last.body, { model: 'org/a', context_length: 16384 });
  assert.deepEqual(commands, []);
});

test('unload requires confirmation, rechecks instance and never retries on conflict', async t => {
  const { run, requests, notices } = setup(t);
  const args = () => [0, 'Unload instance', 1, true];
  await run([0, 'Unload instance', 1, false], { item: loaded });
  await run(args(), { item: loaded, actual: model });
  assert.equal(requests.filter(r => r.method === 'POST').length, 0);
  await run(args(), { item: loaded, conflict: true });
  assert.deepEqual(requests.filter(r => r.method === 'POST').map(r => r.body), [{ instance_id: 'two' }]);
  assert.match(notices.at(-1)[0], /409/);
  assert.doesNotMatch(notices.at(-1)[0], /sensitive/);
});

test('CLI actions require a literal local endpoint and explicit choices', async t => {
  const { run, commands, menus } = setup(t);
  for (const url of ['http://localhost.example', 'https://127.0.0.1', 'http://localhost/proxy', remote.url]) {
    assert.equal(local({ url }), false);
  }
  await run([1, 0], { multi: true, endpoint: remote });
  assert.deepEqual(menus.at(-1), ['Switch session', 'Status', 'Load']);
  await run([], { endpoint: remote, refused: true });
  assert.ok(!menus.at(-1).includes('Start server'));
  await run(['Start server', false], { refused: true });
  await run([0, 'Load with idle TTL', '1024', '0', true]);
  assert.deepEqual(commands, []);
  await run(['Start server', true], { refused: true });
  await run([0, 'Estimate memory', '8192']);
  await run([0, 'Load with idle TTL', '', '', true]);
  assert.deepEqual(commands, [
    ['lms', 'server', 'start', '--bind', '127.0.0.1', '--port', '1234'],
    ['lms', 'load', 'org/a', '--context-length', '8192', '--estimate-only'],
    ['lms', 'load', 'org/a', '--context-length', '16384', '--ttl', '240'],
  ]);
});

test('HF search does not receive tokens; only confirmed download goes to selected endpoint', async t => {
  const { run, commands, requests } = setup(t);
  await run(['Download', 'org/catalog', false]);
  assert.equal(requests.length, 0);
  await run(['Search Hugging Face', 'mlx', 'test query', 0, '4bit', true], { endpoint: remote });
  assert.equal(requests[0].headers, undefined);
  assert.match(requests[0].url, /filter=mlx/);
  assert.equal(requests[1].url, `${remote.url}/api/v1/models/download`);
  assert.deepEqual(requests[1].body, { model: 'https://huggingface.co/org/repo', quantization: '4bit' });
  await run(['Download status', 'job_1'], { endpoint: remote });
  assert.equal(requests[2].url, `${remote.url}/api/v1/models/download/status/job_1`);
  assert.deepEqual(commands, []);
});
