const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const os = require('node:os');

const SOURCE_DIR = process.env.VEGA_ORCHESTRATOR_DIR || path.join(os.homedir(), 'AI-Agent-Orchestrator');
const PYTHON = 'python';

// Real orchestrator code in a throwaway folder with one offline agent, so these
// tests never touch the live run state or send anything to a cloud model.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-run-state-'));
const ORCH_DIR = path.join(SANDBOX, 'orchestrator');
const WORKSPACE_DIR = path.join(SANDBOX, 'project');
const STATE_DIR = path.join(ORCH_DIR, 'state');
const META_FILE = path.join(STATE_DIR, 'orchestrator.run.lock.meta');
const LATEST_FILE = path.join(STATE_DIR, 'latest.json');
const ORCH_SCRIPT = path.join(ORCH_DIR, 'run_offline.py');

fs.mkdirSync(STATE_DIR, { recursive: true });
fs.mkdirSync(WORKSPACE_DIR);
for (const file of [
  'orchestrator.py',
  'project_tests.py',
  'provider_streaming.py',
  'safety_guard.py',
  'provider_policy.py',
  'workspace_guard.py',
  'orchestrator_runtime.py',
  'target_resolver.py',
  'agent_health.py',
]) {
  fs.copyFileSync(path.join(SOURCE_DIR, file), path.join(ORCH_DIR, file));
}
const MOCK_AGENT = path.join(ORCH_DIR, 'mock_acp_agent.py');
fs.copyFileSync(
  path.join(SOURCE_DIR, 'orchestrator-chat-extension', 'test', 'fixtures', 'mock_acp_agent.py'),
  MOCK_AGENT,
);
// The mock agent is not a known provider, so only this entry point lets it past the cost gate.
fs.writeFileSync(ORCH_SCRIPT, [
  'import orchestrator',
  'orchestrator.is_zero_cost_agent = lambda *a, **k: (True, "offline test agent")',
  'raise SystemExit(orchestrator.main())',
  '',
].join('\n'), 'utf8');
fs.writeFileSync(path.join(ORCH_DIR, 'config.json'), JSON.stringify({
  project_path: WORKSPACE_DIR,
  agents: [{
    name: 'cline-test-openrouter-offline',
    label: 'Offline test agent',
    type: 'acp',
    enabled: true,
    zero_cost_only: true,
    command: cp.execFileSync(PYTHON, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim(),
    args: [MOCK_AGENT, 'complete', path.join(SANDBOX, 'prompt.txt')],
    timeout_seconds: 10,
  }],
  safety: {
    paid_fallback: false,
    auto_approve_tools: false,
    persist_tool_approvals: false,
    continue_after_user_denial: false,
    project_mutation_requires_confirmation: true,
  },
}, null, 2), 'utf8');

test.after(() => fs.rmSync(SANDBOX, { recursive: true, force: true }));

function createPayload(task = 'hi') {
  const runId = `test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const payload = {
    runId,
    task,
    chatMode: 'agent',
    executionMode: 'interactive',
    optimizeTier: 'standard',
    projectDir: WORKSPACE_DIR,
    uiMode: true,
    confirm: true,
    autoApprove: true,
    auto_approve: true,
  };
  const tempPath = path.join(os.tmpdir(), `test-payload-${runId}.json`);
  fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2), 'utf8');
  return { tempPath, runId };
}

test('Orchestrator Run-State Lifecycle: 1. Normal run acquires lock, executes, and releases cleanly', () => {
  const { tempPath, runId } = createPayload('hi');
  try {
    const res = cp.spawnSync(PYTHON, ['-u', ORCH_SCRIPT, '--ui-mode', '--task-file', tempPath, '--project', WORKSPACE_DIR], {
      encoding: 'utf8',
      timeout: 45000,
      windowsHide: true,
    });

    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. Stderr: ${res.stderr}`);
    assert.match(res.stdout, /OFFLINE_AGENT_COMPLETE/, 'Output should stream the agent reply');
    assert.doesNotMatch(res.stderr, /Another orchestrator run is active/i, 'No lock collision error');

    // Verify lock metadata was cleanly unlinked after run
    assert.equal(fs.existsSync(META_FILE), false, 'Lock meta file should be unlinked upon exit');

    // Verify latest.json recorded completion
    assert.equal(fs.existsSync(LATEST_FILE), true, 'latest.json should exist');
    const latest = JSON.parse(fs.readFileSync(LATEST_FILE, 'utf8'));
    assert.equal(latest.status, 'completed', 'Run status should be completed');
  } finally {
    try { fs.unlinkSync(tempPath); } catch {}
  }
});

test('Orchestrator Run-State Lifecycle: 2. Back-to-back runs succeed without lock retention', () => {
  const run1 = createPayload('hi');
  const run2 = createPayload('hi');
  try {
    const res1 = cp.spawnSync(PYTHON, ['-u', ORCH_SCRIPT, '--ui-mode', '--task-file', run1.tempPath, '--project', WORKSPACE_DIR], {
      encoding: 'utf8',
      timeout: 45000,
      windowsHide: true,
    });
    assert.equal(res1.status, 0, `Run 1 failed: ${res1.stderr}`);

    const res2 = cp.spawnSync(PYTHON, ['-u', ORCH_SCRIPT, '--ui-mode', '--task-file', run2.tempPath, '--project', WORKSPACE_DIR], {
      encoding: 'utf8',
      timeout: 45000,
      windowsHide: true,
    });
    assert.equal(res2.status, 0, `Run 2 failed: ${res2.stderr}`);
    assert.doesNotMatch(res2.stderr, /Another orchestrator run is active/i, 'Back-to-back run should succeed without lock retention');
  } finally {
    try { fs.unlinkSync(run1.tempPath); } catch {}
    try { fs.unlinkSync(run2.tempPath); } catch {}
  }
});

test('Orchestrator Run-State Lifecycle: 3. Error/Abort releases run lock inside finally block', () => {
  // Test with invalid CLI flag that raises early exit
  const res = cp.spawnSync(PYTHON, ['-u', ORCH_SCRIPT, '--non-existent-option-xyz'], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  // Exits with error
  assert.notEqual(res.status, 0);

  // Lock must NOT be held
  const check = createPayload('hi');
  try {
    const resCheck = cp.spawnSync(PYTHON, ['-u', ORCH_SCRIPT, '--ui-mode', '--task-file', check.tempPath, '--project', WORKSPACE_DIR], {
      encoding: 'utf8',
      timeout: 45000,
      windowsHide: true,
    });
    assert.equal(resCheck.status, 0, `Subsequent run after error failed: ${resCheck.stderr}`);
    assert.doesNotMatch(resCheck.stderr, /Another orchestrator run is active/i);
  } finally {
    try { fs.unlinkSync(check.tempPath); } catch {}
  }
});

test('Orchestrator Run-State Lifecycle: 4. Stale lock auto-recovers when owner PID is dead', () => {
  // Simulate an abandoned stale lock left behind with a dead PID (999999)
  const staleInfo = {
    pid: 999999,
    start_time: (Date.now() / 1000) - 300,
    heartbeat: (Date.now() / 1000) - 300,
    run_id: 'stale-test-run',
  };
  fs.writeFileSync(META_FILE, JSON.stringify(staleInfo), 'utf8');

  // Verify meta file exists before launch
  assert.equal(fs.existsSync(META_FILE), true);

  const { tempPath } = createPayload('hi');
  try {
    const res = cp.spawnSync(PYTHON, ['-u', ORCH_SCRIPT, '--ui-mode', '--task-file', tempPath, '--project', WORKSPACE_DIR], {
      encoding: 'utf8',
      timeout: 45000,
      windowsHide: true,
    });

    assert.equal(res.status, 0, `Expected auto-recovery and exit 0, got ${res.status}. Stderr: ${res.stderr}`);
    assert.match(res.stdout, /OFFLINE_AGENT_COMPLETE/, 'Should stream reply normally');
    assert.doesNotMatch(res.stderr, /Another orchestrator run is active/i, 'Should auto-recover without throwing lock error');
    assert.equal(fs.existsSync(META_FILE), false, 'Meta file should be cleanly removed after successful run');
  } finally {
    try { fs.unlinkSync(tempPath); } catch {}
  }
});

test('Orchestrator Run-State Lifecycle: 5. Genuinely active concurrent run is safely guarded within TTL', async () => {
  // Spawn a Python subprocess that holds the run lock for 6.0 seconds
  const lockHoldScript = `
import sys, time
sys.path.insert(0, r"${ORCH_DIR}")
import orchestrator

with orchestrator.orchestrator_run_lock(timeout_seconds=0.5):
    print("LOCK_ACQUIRED", flush=True)
    time.sleep(6.0)
print("LOCK_RELEASED", flush=True)
`;
  const holder = cp.spawn(PYTHON, ['-c', lockHoldScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  // Wait until lock is acquired and meta file is written
  const startWait = Date.now();
  while (!fs.existsSync(META_FILE) && Date.now() - startWait < 5000) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(fs.existsSync(META_FILE), true, 'Holder should have acquired lock and written meta file');

  // Attempt concurrent run while holder PID is live
  const { tempPath } = createPayload('hi');
  try {
    const concurrentRes = cp.spawnSync(PYTHON, ['-u', ORCH_SCRIPT, '--ui-mode', '--task-file', tempPath, '--project', WORKSPACE_DIR], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });

    // Should be safely rejected with the active lock error
    assert.notEqual(concurrentRes.status, 0, 'Concurrent attempt should not succeed while active process holds lock');
    assert.match(concurrentRes.stderr, /Another orchestrator run is active/i, 'Should warn about active run');
  } finally {
    try { fs.unlinkSync(tempPath); } catch {}
    try { holder.kill(); } catch {}
  }

  // Wait for holder process to terminate
  await new Promise((resolve) => {
    holder.on('close', resolve);
    setTimeout(resolve, 1000);
  });
});
