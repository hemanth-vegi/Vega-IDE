/**
 * Vega IDE Orchestrator Run-Lock Recovery & Stale PID Guard
 *
 * Inspects `state/orchestrator.run.lock.meta`, `state/orchestrator.run.lock`,
 * and `state/latest.json` to automatically recover from crashed/dead-PID locks
 * while protecting genuinely live running orchestrator PIDs (unless --force-unlock
 * / forceUnlock is explicitly requested).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'stopped_by_user_denial',
  'stopped_by_safety_guard',
  'stopped_single_agent_test',
  'cancelled_by_user',
  'idle',
]);

function isProcessAlive(pid, probe = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    probe(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function clearRunningStateFile(latestPath, reason) {
  const state = readJsonSafe(latestPath);
  if (!state) return false;
  let changed = false;
  if (state.status === 'running') {
    state.status = 'idle';
    state.finished_at = new Date().toISOString();
    changed = true;
  }
  if (reason) {
    state.reset_at = new Date().toISOString();
    state.reset_reason = reason;
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(latestPath, JSON.stringify(state, null, 2), 'utf8');
  }
  return changed;
}

function unlinkIfExists(filePath) {
  if (!fs.existsSync(filePath)) return false;
  fs.unlinkSync(filePath);
  return true;
}

function recoverOrchestratorLock(stateDir, options = {}) {
  const resolvedStateDir = path.resolve(stateDir);
  const metaPath = path.join(resolvedStateDir, 'orchestrator.run.lock.meta');
  const lockPath = path.join(resolvedStateDir, 'orchestrator.run.lock');
  const latestPath = path.join(resolvedStateDir, 'latest.json');

  const forceUnlock = Boolean(options.forceUnlock);
  const lockTtlMs = typeof options.lockTtlMs === 'number' && options.lockTtlMs > 0
    ? options.lockTtlMs
    : 120_000;
  const pidAliveProbe = typeof options.pidAliveProbe === 'function'
    ? options.pidAliveProbe
    : isProcessAlive;
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();

  const meta = readJsonSafe(metaPath);
  const latest = readJsonSafe(latestPath);

  let ownerPid = null;
  if (meta && Number.isInteger(meta.pid) && meta.pid > 0) {
    ownerPid = meta.pid;
  } else if (latest && Number.isInteger(latest.pid) && latest.pid > 0) {
    ownerPid = latest.pid;
  }

  if (forceUnlock) {
    const removedMeta = unlinkIfExists(metaPath);
    const removedLock = unlinkIfExists(lockPath);
    const updatedState = clearRunningStateFile(latestPath, 'force-unlock');
    return {
      recovered: removedMeta || removedLock || updatedState,
      active: false,
      pid: ownerPid,
      reason: 'force-unlock',
    };
  }

  const hasMetaFile = fs.existsSync(metaPath);
  const hasLockFile = fs.existsSync(lockPath);
  if (!hasMetaFile && !hasLockFile) {
    return { recovered: false, active: false, pid: null, reason: 'no-lock' };
  }

  const status = latest && typeof latest.status === 'string' ? latest.status : 'unknown';
  const heartbeatMs = toEpochMs(meta && (meta.heartbeat ?? meta.start_time))
    ?? toEpochMs(latest && (latest.heartbeat_at ?? latest.resumed_at ?? latest.created_at));

  const ownerAlive = ownerPid !== null ? Boolean(pidAliveProbe(ownerPid)) : false;

  let isStale = false;
  let staleReason = '';

  if (ownerPid !== null && !ownerAlive) {
    isStale = true;
    staleReason = `dead-pid:${ownerPid}`;
  } else if (TERMINAL_STATUSES.has(status) && !ownerAlive) {
    isStale = true;
    staleReason = `terminal-status:${status}`;
  } else if (!ownerAlive && heartbeatMs !== null && (nowMs - heartbeatMs) > lockTtlMs) {
    isStale = true;
    staleReason = `ttl-expired:${Math.round((nowMs - heartbeatMs) / 1000)}s`;
  } else if (!ownerAlive && ownerPid === null && hasMetaFile && meta === null) {
    isStale = true;
    staleReason = 'corrupt-lock-meta';
  }

  if (isStale) {
    let removedMeta = false;
    let removedLock = false;
    try {
      removedMeta = unlinkIfExists(metaPath);
    } catch (err) {
      return { recovered: false, active: true, pid: ownerPid, reason: `unlink-meta-failed:${err.code || err.message}` };
    }
    try {
      removedLock = unlinkIfExists(lockPath);
    } catch (err) {
      return { recovered: false, active: true, pid: ownerPid, reason: `unlink-lock-failed:${err.code || err.message}` };
    }
    clearRunningStateFile(latestPath, staleReason);
    return {
      recovered: removedMeta || removedLock,
      active: false,
      pid: ownerPid,
      reason: staleReason,
    };
  }

  return {
    recovered: false,
    active: true,
    pid: ownerPid,
    reason: ownerAlive ? `active-pid:${ownerPid}` : 'active-lock',
  };
}

function parseCliArgs(argv) {
  const args = { forceUnlock: false, stateDir: path.join(os.homedir(), 'AI-Agent-Orchestrator', 'state') };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--force-unlock') {
      args.forceUnlock = true;
    } else if (token === '--state-dir' && i + 1 < argv.length) {
      args.stateDir = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = recoverOrchestratorLock(cli.stateDir, { forceUnlock: cli.forceUnlock });
  if (result.active && !cli.forceUnlock) {
    console.error(`ERROR: Another orchestrator run is active (pid=${result.pid ?? 'unknown'}); shared run state was not changed.`);
    process.exit(1);
  }
  console.log(JSON.stringify(result));
}

module.exports = {
  isProcessAlive,
  recoverOrchestratorLock,
  parseCliArgs,
};
