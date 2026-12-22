const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const config = require('../vega.config.js');

// The extension imports the editor API at load time; only the settings lookup is needed here.
let orchestratorPath = '';
const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'vscode') {
    return { workspace: { getConfiguration: () => ({ get: () => orchestratorPath }) } };
  }
  return originalLoad.call(this, request, ...rest);
};
const monitors = config.getActiveAppDirs().map((app) => path.join(app.appDir, 'extensions', 'vega-ai-monitor'));
const monitor = require(path.join(monitors[0], 'extension.js'));

const NOW = Date.parse('2026-12-22T12:00:00Z');

function withState(files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-monitor-'));
  fs.mkdirSync(path.join(dir, 'state'));
  for (const [name, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  }
  return Promise.resolve(run(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('Monitor: reports READY with live cooldowns from the state files', () => withState({
  'orchestrator.py': '',
  'config.json': { agents: [{ name: 'a', type: 'cline_cli' }, { name: 'b', type: 'acp', enabled: false }] },
  'state/latest.json': { status: 'completed' },
  'state/circuit_breakers.json': { breakers: {
    'model:groq:llama': { open_until: NOW / 1000 + 90, reason: 'rate_limit' },
    'provider:gemini': { open_until: NOW / 1000 - 5, reason: 'failure' },
  } },
}, async (dir) => {
  const state = await monitor.readOrchestratorState(dir, NOW);
  assert.deepEqual(state.cooldowns, [{ name: 'groq:llama', reason: 'rate_limit', remainingSeconds: 90 }]);
  assert.deepEqual(state.routes, ['a']);
  assert.equal(state.running, false);
  assert.equal(monitor.orchestratorStatusText({ ...state, online: true }), 'READY - 1 cooling down');
}));

test('Monitor: a run counts as RUNNING only while its process is alive', async () => {
  const run = { status: 'running', active_agent: 'a', heartbeat_at: new Date(NOW - 14 * 60 * 1000).toISOString() };
  await withState({ 'orchestrator.py': '', 'state/latest.json': { ...run, pid: process.pid } }, async (dir) => {
    const live = await monitor.readOrchestratorState(dir, NOW);
    assert.equal(live.running, true);
    assert.equal(live.activeAgent, 'a');
    assert.equal((await monitor.readOrchestratorState(dir, NOW + 24 * 3600 * 1000)).running, false);
  });
  await withState({ 'orchestrator.py': '', 'state/latest.json': { ...run, pid: 2 ** 30 } }, async (dir) => {
    const dead = await monitor.readOrchestratorState(dir, NOW);
    assert.equal(dead.running, false);
    assert.equal(dead.lastRun, 'interrupted');
  });
});

test('Monitor: missing or corrupt state files do not mean offline, a missing install does', async () => {
  await withState({ 'orchestrator.py': '', 'state/latest.json': '{broken' }, async (dir) => {
    const state = await monitor.readOrchestratorState(dir, NOW);
    assert.equal(state.installed, true);
    assert.deepEqual(state.cooldowns, []);
    orchestratorPath = path.join(dir, 'orchestrator.py');
    assert.equal((await monitor.checkOrchestrator()).online, true);
  });
  await withState({}, async (dir) => {
    assert.equal((await monitor.readOrchestratorState(dir, NOW)).installed, false);
  });
  assert.equal(monitor.orchestratorStatusText({ online: false }), 'OFFLINE - Stand By');
});

test('Monitor: every active app ships the same monitor build', () => {
  for (const name of ['extension.js', 'sidebar.html']) {
    const builds = new Set(monitors.map((dir) => fs.readFileSync(path.join(dir, name), 'utf8')));
    assert.equal(builds.size, 1, name);
  }
});
