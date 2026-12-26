const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { recoverOrchestratorLock, isProcessAlive } = require(path.join(ROOT, 'orchestrator_lock.js'));
const config = require(path.join(ROOT, 'vega.config.js'));
const activeAppDir = config.getActiveAppDirs()[0]?.appDir || path.join(ROOT, 'vscode-win32-x64', 'resources', 'app');
const { resetOrchestratorRunState } = require(path.join(
  activeAppDir,
  'extensions',
  'orchestrator-chat',
  'out',
  'src',
  'chatBackend.js',
));

function makeTempStateEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-lock-test-'));
  const scriptPath = path.join(base, 'orchestrator.py');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(scriptPath, '# synthetic test placeholder\n', 'utf8');
  return {
    base,
    scriptPath,
    stateDir,
    metaPath: path.join(stateDir, 'orchestrator.run.lock.meta'),
    lockPath: path.join(stateDir, 'orchestrator.run.lock'),
    latestPath: path.join(stateDir, 'latest.json'),
  };
}

test('Lock Recovery: auto-recovers stale dead-PID lock and transitions running state to idle', () => {
  const env = makeTempStateEnv();
  try {
    fs.writeFileSync(env.lockPath, '\0', 'utf8');
    fs.writeFileSync(env.metaPath, JSON.stringify({
      pid: 999999,
      start_time: (Date.now() / 1000) - 600,
      heartbeat: (Date.now() / 1000) - 600,
      run_id: 'crashed-run',
    }), 'utf8');
    fs.writeFileSync(env.latestPath, JSON.stringify({
      status: 'running',
      pid: 999999,
      run_id: 'crashed-run',
    }), 'utf8');

    const result = recoverOrchestratorLock(env.stateDir, {
      pidAliveProbe: () => false,
    });

    assert.equal(result.recovered, true);
    assert.equal(result.active, false);
    assert.match(result.reason, /^dead-pid:/);
    assert.equal(fs.existsSync(env.metaPath), false);
    assert.equal(fs.existsSync(env.lockPath), false);
    const updated = JSON.parse(fs.readFileSync(env.latestPath, 'utf8'));
    assert.equal(updated.status, 'idle');
  } finally {
    fs.rmSync(env.base, { recursive: true, force: true });
  }
});

test('Lock Protection: genuinely active live PID lock is NOT cleared automatically', () => {
  const env = makeTempStateEnv();
  try {
    assert.equal(isProcessAlive(process.pid), true);
    fs.writeFileSync(env.lockPath, '\0', 'utf8');
    fs.writeFileSync(env.metaPath, JSON.stringify({
      pid: process.pid,
      start_time: Date.now() / 1000,
      heartbeat: Date.now() / 1000,
      run_id: 'live-run',
    }), 'utf8');
    fs.writeFileSync(env.latestPath, JSON.stringify({
      status: 'running',
      pid: process.pid,
      run_id: 'live-run',
    }), 'utf8');

    const result = recoverOrchestratorLock(env.stateDir);
    assert.equal(result.recovered, false);
    assert.equal(result.active, true);
    assert.equal(result.pid, process.pid);
    assert.equal(fs.existsSync(env.metaPath), true);
    assert.equal(fs.existsSync(env.lockPath), true);

    // CLI without --force-unlock must exit non-zero and protect the lock
    const cliBlocked = cp.spawnSync(process.execPath, [
      path.join(ROOT, 'orchestrator_lock.js'),
      '--state-dir',
      env.stateDir,
    ], { encoding: 'utf8', windowsHide: true });
    assert.notEqual(cliBlocked.status, 0);
    assert.match(cliBlocked.stderr, /Another orchestrator run is active/);
    assert.equal(fs.existsSync(env.metaPath), true);
  } finally {
    fs.rmSync(env.base, { recursive: true, force: true });
  }
});

test('Lock Recovery CLI: --force-unlock explicitly clears stuck lock and resets running state', () => {
  const env = makeTempStateEnv();
  try {
    fs.writeFileSync(env.lockPath, '\0', 'utf8');
    fs.writeFileSync(env.metaPath, JSON.stringify({
      pid: process.pid,
      start_time: Date.now() / 1000,
      heartbeat: Date.now() / 1000,
      run_id: 'stuck-run',
    }), 'utf8');
    fs.writeFileSync(env.latestPath, JSON.stringify({
      status: 'running',
      pid: process.pid,
      run_id: 'stuck-run',
    }), 'utf8');

    const cliForced = cp.spawnSync(process.execPath, [
      path.join(ROOT, 'orchestrator_lock.js'),
      '--force-unlock',
      '--state-dir',
      env.stateDir,
    ], { encoding: 'utf8', windowsHide: true });

    assert.equal(cliForced.status, 0, `Expected exit 0, got ${cliForced.status}: ${cliForced.stderr}`);
    assert.equal(fs.existsSync(env.metaPath), false);
    assert.equal(fs.existsSync(env.lockPath), false);
    const updated = JSON.parse(fs.readFileSync(env.latestPath, 'utf8'));
    assert.equal(updated.status, 'idle');
    assert.equal(updated.reset_reason, 'force-unlock');
  } finally {
    fs.rmSync(env.base, { recursive: true, force: true });
  }
});

test('Extension chatBackend: resetOrchestratorRunState clears the lock and resets a stuck run to idle', async () => {
  const env = makeTempStateEnv();
  try {
    // Stale-vs-live PID protection lives in orchestrator_lock.js and is covered above;
    // the extension only exposes the explicit, user-triggered reset.
    fs.writeFileSync(env.lockPath, '\0', 'utf8');
    fs.writeFileSync(env.metaPath, JSON.stringify({ pid: 999999, heartbeat: 1 }), 'utf8');
    fs.writeFileSync(env.latestPath, JSON.stringify({
      status: 'running',
      run_id: 'stuck-run',
      active_agent: 'agent-a',
      events: [{ event_id: 4 }],
    }), 'utf8');

    const resetRes = await resetOrchestratorRunState(env.scriptPath);
    assert.equal(resetRes.success, true);
    assert.equal(fs.existsSync(env.metaPath), false);
    assert.equal(fs.existsSync(env.lockPath), false);
    const updated = JSON.parse(fs.readFileSync(env.latestPath, 'utf8'));
    assert.equal(updated.status, 'idle');
    assert.equal(updated.previous_status, 'running');
    assert.equal(updated.active_agent, undefined);
    assert.equal(updated.latest_event.event_type, 'run_reset');
    assert.equal(updated.latest_event.event_id, 5);

    // Resetting again with no lock present is harmless.
    assert.equal((await resetOrchestratorRunState(env.scriptPath)).success, true);
  } finally {
    fs.rmSync(env.base, { recursive: true, force: true });
  }
});

test('Product Manifest: Copilot chat clutter purged while preserving Vega IDE + Continue + Orchestrator', () => {
  const appDirs = config.getActiveAppDirs();
  assert.ok(appDirs.length > 0, 'Expected at least one active app dir');
  for (const app of appDirs) {
    const prod = JSON.parse(fs.readFileSync(app.productJson, 'utf8'));
    assert.equal(prod.nameShort, 'Vega IDE');
    assert.equal(prod.applicationName, 'vega');
    assert.equal(prod.defaultChatAgent?.providerExtensionId, 'continue.continue');
    assert.equal(prod.defaultChatAgent?.provider?.default?.id, 'github');
    assert.notEqual(prod.defaultChatAgent?.provider?.default?.id, 'orchestrator');
    for (const forbiddenKey of config.PRODUCT_BRANDING.keysToDelete) {
      assert.equal(prod[forbiddenKey], undefined, `Unexpected key ${forbiddenKey} in ${app.productJson}`);
    }
    assert.equal(
      Array.isArray(prod.builtInExtensionsEnabledWithAutoUpdates),
      true,
      `builtInExtensionsEnabledWithAutoUpdates must be an Array in ${app.productJson}`,
    );
    assert.equal(
      prod.builtInExtensionsEnabledWithAutoUpdates.some(k => /copilot/i.test(String(k))),
      false,
      `Copilot key remained in builtInExtensionsEnabledWithAutoUpdates of ${app.productJson}`,
    );
    assert.equal(
      Array.isArray(prod.extensionsForceVersionByQuality),
      true,
      `extensionsForceVersionByQuality must be an Array in ${app.productJson}`,
    );
    assert.equal(
      prod.extensionsForceVersionByQuality.some(k => /copilot/i.test(String(k))),
      false,
      `Copilot key remained in extensionsForceVersionByQuality of ${app.productJson}`,
    );
    assert.equal(
      Array.isArray(prod.chatSessionRecommendations),
      true,
      `chatSessionRecommendations must be an Array in ${app.productJson}`,
    );
    assert.equal(
      prod.chatSessionRecommendations.length,
      0,
      `chatSessionRecommendations must be empty in ${app.productJson}`,
    );
    assert.equal(
      Array.isArray(prod.extensionsEnabledWithApiProposalVersion),
      true,
      `extensionsEnabledWithApiProposalVersion must be an Array in ${app.productJson}`,
    );
    assert.equal(
      prod.extensionsEnabledWithApiProposalVersion.some(k => /copilot/i.test(String(k))),
      false,
      `Copilot key remained in extensionsEnabledWithApiProposalVersion of ${app.productJson}`,
    );
    assert.equal(
      Array.isArray(prod.remoteDefaultExtensionsIfInstalledLocally),
      true,
      `remoteDefaultExtensionsIfInstalledLocally must be an Array in ${app.productJson}`,
    );
    assert.equal(
      prod.remoteDefaultExtensionsIfInstalledLocally.some(k => /copilot/i.test(String(k))),
      false,
      `Copilot key remained in remoteDefaultExtensionsIfInstalledLocally of ${app.productJson}`,
    );
    if (prod.extensionProperties) {
      assert.equal(
        Object.keys(prod.extensionProperties).some(k => /copilot/i.test(k)),
        false,
        `Copilot key remained in extensionProperties of ${app.productJson}`,
      );
    }
    if (prod.extensionEnabledApiProposals) {
      const invalidSet = new Set(config.INVALID_API_PROPOSALS || ['timeline', 'agentsWindowActivation']);
      for (const [extKey, proposals] of Object.entries(prod.extensionEnabledApiProposals)) {
        assert.equal(/copilot/i.test(extKey), false, `Copilot key remained in extensionEnabledApiProposals: ${extKey}`);
        if (Array.isArray(proposals)) {
          for (const p of proposals) {
            assert.equal(invalidSet.has(String(p)), false, `Invalid API proposal ${p} remained for ${extKey} in ${app.productJson}`);
          }
        }
      }
    }
  }
});

test('patchProductJson: preserves builtInExtensionsEnabledWithAutoUpdates and 1.151+ array fields as valid Arrays', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vega-product-patch-test-'));
  try {
    // Case A: stock-like product.json with Copilot entries
    const stockLikePath = path.join(base, 'stock-product.json');
    fs.writeFileSync(stockLikePath, JSON.stringify({
      version: '1.151.1',
      builtInExtensionsEnabledWithAutoUpdates: ['GitHub.copilot-chat'],
      extensionsForceVersionByQuality: ['github.copilot-chat', 'github.copilot'],
      chatSessionRecommendations: [{ extensionId: 'GitHub.copilot-chat' }],
      extensionsEnabledWithApiProposalVersion: ['GitHub.copilot-chat', 'ms-vscode.vscode-commander'],
      remoteDefaultExtensionsIfInstalledLocally: ['GitHub.copilot', 'GitHub.vscode-pull-request-github'],
    }), 'utf8');

    assert.equal(config.patchProductJson(stockLikePath), true);
    const patchedStock = JSON.parse(fs.readFileSync(stockLikePath, 'utf8'));
    assert.deepEqual(patchedStock.builtInExtensionsEnabledWithAutoUpdates, []);
    assert.deepEqual(patchedStock.extensionsForceVersionByQuality, []);
    assert.deepEqual(patchedStock.chatSessionRecommendations, []);
    assert.deepEqual(patchedStock.extensionsEnabledWithApiProposalVersion, ['ms-vscode.vscode-commander']);
    assert.deepEqual(patchedStock.remoteDefaultExtensionsIfInstalledLocally, ['GitHub.vscode-pull-request-github']);

    // Case B: degraded product.json with null / omitted keys
    const degradedPath = path.join(base, 'degraded-product.json');
    fs.writeFileSync(degradedPath, JSON.stringify({
      version: '1.151.1',
      builtInExtensionsEnabledWithAutoUpdates: null,
    }), 'utf8');

    assert.equal(config.patchProductJson(degradedPath), true);
    const patchedDegraded = JSON.parse(fs.readFileSync(degradedPath, 'utf8'));
    assert.equal(Array.isArray(patchedDegraded.builtInExtensionsEnabledWithAutoUpdates), true);
    assert.deepEqual(patchedDegraded.builtInExtensionsEnabledWithAutoUpdates, []);
    assert.equal(Array.isArray(patchedDegraded.extensionsForceVersionByQuality), true);
    assert.deepEqual(patchedDegraded.extensionsForceVersionByQuality, []);
    assert.equal(Array.isArray(patchedDegraded.chatSessionRecommendations), true);
    assert.deepEqual(patchedDegraded.chatSessionRecommendations, []);
    assert.equal(Array.isArray(patchedDegraded.extensionsEnabledWithApiProposalVersion), true);
    assert.deepEqual(patchedDegraded.extensionsEnabledWithApiProposalVersion, []);
    assert.equal(Array.isArray(patchedDegraded.remoteDefaultExtensionsIfInstalledLocally), true);
    assert.deepEqual(patchedDegraded.remoteDefaultExtensionsIfInstalledLocally, []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
