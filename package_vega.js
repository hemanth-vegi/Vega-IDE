/**
 * Vega IDE Assembly and Packaging Module
 * 
 * Reusable, idempotent assembly of the Vega IDE distribution.
 */

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const config = require('./vega.config.js');

function removeIfExists(targetPath, verbose, label) {
  if (fs.existsSync(targetPath)) {
    fs.rmSync(targetPath, { recursive: true, force: true });
    if (verbose && label) console.log(`[PRUNED] ${label}: ${targetPath}`);
  }
}

function pruneSrcDirs(extDestDir, verbose) {
  const srcDir = path.join(extDestDir, 'src');
  const nestedSrcDir = path.join(srcDir, 'src');
  removeIfExists(nestedSrcDir, verbose, 'stale nested src/src');
  removeIfExists(srcDir, verbose, 'stale src');
}

function pruneNonAllowlistedEntries(destDir, allowedNames, verbose) {
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
    return;
  }
  const allowed = new Set(allowedNames.map(n => n.toLowerCase()));
  for (const entry of fs.readdirSync(destDir)) {
    if (!allowed.has(entry.toLowerCase())) {
      removeIfExists(path.join(destDir, entry), verbose, 'non-runtime entry');
    }
  }
}

function syncAllowlistedExtension(srcDir, destDir, allowedNames, verbose) {
  pruneNonAllowlistedEntries(destDir, allowedNames, verbose);
  for (const name of allowedNames) {
    const srcPath = path.join(srcDir, name);
    const destPath = path.join(destDir, name);
    if (fs.existsSync(srcPath)) {
      config.copyRecursiveSync(srcPath, destPath);
    }
  }
  pruneSrcDirs(destDir, verbose);
}

function syncOrchestratorChatExtension(orchSource, destDir, verbose) {
  const allowedTopLevel = ['package.json', 'out', 'resources', 'README.md'];
  pruneNonAllowlistedEntries(destDir, allowedTopLevel, verbose);

  // Copy package.json, resources, README.md if present
  for (const name of ['package.json', 'resources', 'README.md']) {
    const srcPath = path.join(orchSource, name);
    const destPath = path.join(destDir, name);
    if (fs.existsSync(srcPath)) {
      config.copyRecursiveSync(srcPath, destPath);
    }
  }

  // Cleanly replace out/ with only freshly compiled out/src/
  const destOut = path.join(destDir, 'out');
  const srcOutSrc = path.join(orchSource, 'out', 'src');
  const destOutSrc = path.join(destOut, 'src');
  if (!fs.existsSync(srcOutSrc)) {
    throw new Error(`Compiled output missing at ${srcOutSrc}`);
  }
  removeIfExists(destOut, false);
  fs.mkdirSync(destOutSrc, { recursive: true });
  config.copyRecursiveSync(srcOutSrc, destOutSrc);

  pruneSrcDirs(destDir, verbose);
}

function syncContinueExtension(continueSource, destDir, verbose) {
  const excludedNames = new Set(['src', 'package.json.bak', 'tsconfig.e2e.json', 'continue_tutorial.py']);
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  for (const entry of fs.readdirSync(continueSource)) {
    if (excludedNames.has(entry.toLowerCase())) continue;
    config.copyRecursiveSync(path.join(continueSource, entry), path.join(destDir, entry));
  }
  for (const excluded of excludedNames) {
    removeIfExists(path.join(destDir, excluded), verbose, `excluded continue entry (${excluded})`);
  }
  pruneSrcDirs(destDir, verbose);
}

async function packageVega(options = {}) {
  const verbose = options.verbose !== false;
  if (verbose) console.log('=== STARTING VEGA IDE ASSEMBLY & PACKAGING ===');

  const srcBase = config.SRC_BASE;
  const targetDir = config.TARGET_DIR;
  const continueInjectedDir = path.join(config.ROOT_DIR, 'vscode', 'extensions', 'continue');

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const codeExe = path.join(targetDir, 'Code.exe');
  const vegaExe = path.join(targetDir, 'vega.exe');
  const rootProductPath = path.join(targetDir, 'resources', 'app', 'product.json');
  const hasExistingDist = fs.existsSync(vegaExe) && fs.existsSync(rootProductPath);
  const vegaLocked = config.isProcessRunning('vega.exe') || config.isExeLocked(vegaExe);
  const cliArgs = process.argv.slice(2);
  const explicitSkipBaseSync = options.skipBaseSync === true ||
    process.env.VEGA_SKIP_BASE_SYNC === '1' ||
    cliArgs.includes('--skip-base-sync') ||
    cliArgs.includes('--extensions-only');

  let skipBaseSync = false;
  if (explicitSkipBaseSync) {
    skipBaseSync = true;
    if (verbose) console.log('[INFO] Base binary/commit sync skipped by flag/option; patching product.json and Vega-owned extensions only.');
  } else if (vegaLocked && hasExistingDist) {
    skipBaseSync = true;
    if (verbose) console.log('[INFO] vega.exe is currently running/locked; skipping base binary/commit sync to avoid clobbering existing distribution and proceeding to product.json + Vega-owned extension sync.');
  } else if (vegaLocked && !hasExistingDist) {
    const error = new Error('Cannot synchronize vega.exe while it is running or locked and no existing distribution is present.');
    error.code = 'VEGA_EXECUTABLE_LOCKED';
    throw error;
  }

  if (!skipBaseSync) {
    // 1. Copy top-level executables and assets from VS Code source base if present
    if (fs.existsSync(srcBase)) {
      if (verbose) console.log(`[BASE] Copying base application files from ${srcBase}...`);
      try {
        const topFiles = fs.readdirSync(srcBase);
        for (const file of topFiles) {
          if (file.startsWith('is-') && file.endsWith('.tmp')) continue;
          const fullSrc = path.join(srcBase, file);
          if (!fs.existsSync(fullSrc)) continue;
          const stat = fs.statSync(fullSrc);
          if (stat.isFile()) {
            const fullDest = path.join(targetDir, file);
            try {
              fs.copyFileSync(fullSrc, fullDest);
            } catch (err) {
              throw new Error(`Failed to copy base application file ${fullSrc} to ${fullDest}: ${err.message}`, { cause: err });
            }
          }
        }
      } catch (err) {
        throw new Error(`Could not copy base application files from ${srcBase}: ${err.message}`, { cause: err });
      }
    } else {
      if (verbose) console.log(`[INFO] Source base ${srcBase} not found; using existing ${targetDir} binaries.`);
    }

    // 2. Ensure Vega always uses the same VS Code runtime version as Code.exe.
    const syncedVegaExe = config.syncVegaExecutable(codeExe);
    if (verbose) console.log(`[SYNCHRONIZED] ${syncedVegaExe} from ${codeExe}`);

    // Also create/update vega.VisualElementsManifest.xml
    const vegaManifest = path.join(targetDir, 'vega.VisualElementsManifest.xml');
    const codeManifest = path.join(targetDir, 'Code.VisualElementsManifest.xml');
    if (fs.existsSync(codeManifest) && !fs.existsSync(vegaManifest)) {
      try {
        fs.copyFileSync(codeManifest, vegaManifest);
      } catch (err) {
        throw new Error(`Failed to copy ${codeManifest} to ${vegaManifest}: ${err.message}`, { cause: err });
      }
    }

    // 3. Copy commit folder assets if source commit folder exists
    if (fs.existsSync(srcBase)) {
      try {
        const srcEntries = fs.readdirSync(srcBase);
        const commitDirs = [];
        for (const entry of srcEntries) {
          if (!/^[0-9a-f]{10}$/i.test(entry)) continue;
          const fullSrc = path.join(srcBase, entry);
          if (!fs.existsSync(fullSrc)) continue;
          const stat = fs.statSync(fullSrc);
          if (stat.isDirectory()) {
            let version = '';
            const pPath = path.join(fullSrc, 'resources', 'app', 'product.json');
            if (fs.existsSync(pPath)) {
              try {
                version = JSON.parse(fs.readFileSync(pPath, 'utf8')).version || '';
              } catch (_) {}
            }
            commitDirs.push({ entry, fullSrc, version, mtime: stat.mtimeMs });
          }
        }

        // Sync each commit directory
        for (const item of commitDirs) {
          if (verbose) console.log(`[COMMIT ASSETS] Found commit directory ${item.entry} (v${item.version || 'unknown'}) in source base, syncing...`);
          const destCommit = path.join(targetDir, item.entry);
          config.copyRecursiveSync(item.fullSrc, destCommit);
        }

        // Sync active commit matching codeExe version (or newest) into target root
        let activeCommitItem = null;
        let codeVersion = '';
        try {
          codeVersion = cp.execSync(
            `powershell -NoProfile -Command "(Get-Item '${codeExe}').VersionInfo.ProductVersion"`,
            { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }
          ).trim().split('.').slice(0, 3).join('.');
        } catch (_) {}

        if (codeVersion) {
          activeCommitItem = commitDirs.find(c => c.version === codeVersion);
        }
        if (!activeCommitItem && commitDirs.length > 0) {
          commitDirs.sort((a, b) => b.mtime - a.mtime);
          activeCommitItem = commitDirs[0];
        }

        if (activeCommitItem) {
          if (verbose) console.log(`[COMMIT ASSETS] Syncing active commit ${activeCommitItem.entry} to target root...`);
          config.copyRecursiveSync(activeCommitItem.fullSrc, targetDir);
        }
      } catch (err) {
        throw new Error(`Failed to synchronize VS Code commit assets from ${srcBase}: ${err.message}`, { cause: err });
      }

      // Sync bin directory and generate vega CLI launchers
      const srcBin = path.join(srcBase, 'bin');
      const destBin = path.join(targetDir, 'bin');
      if (fs.existsSync(srcBin)) {
        config.copyRecursiveSync(srcBin, destBin);
        const codeCmd = path.join(destBin, 'code.cmd');
        const cleanCodeCmd = `@echo off\r\nsetlocal\r\nset VSCODE_DEV=\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0..\\Code.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\r\nIF %ERRORLEVEL% NEQ 0 EXIT /b %ERRORLEVEL%\r\nendlocal\r\n`;
        fs.writeFileSync(codeCmd, cleanCodeCmd, 'utf8');

        const vegaCmd = path.join(destBin, 'vega.cmd');
        const cleanVegaCmd = `@echo off\r\nsetlocal\r\nset VSCODE_DEV=\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0..\\vega.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\r\nIF %ERRORLEVEL% NEQ 0 EXIT /b %ERRORLEVEL%\r\nendlocal\r\n`;
        fs.writeFileSync(vegaCmd, cleanVegaCmd, 'utf8');

        const vegaSh = path.join(destBin, 'vega');
        const cleanVegaSh = `#!/usr/bin/env sh\nELECTRON_RUN_AS_NODE=1 exec "$(dirname "$0")/../vega.exe" "$(dirname "$0")/../resources/app/out/cli.js" "$@"\n`;
        fs.writeFileSync(vegaSh, cleanVegaSh, 'utf8');

        if (verbose) console.log(`[CLI SYNCED] Synced bin scripts: vega.cmd, code.cmd in ${destBin}`);
      }
    }
  }

  // 4. Rebrand product.json across all discovered active app directories
  if (verbose) console.log('[BRANDING] Applying surgical Vega IDE rebranding to product.json...');
  const appDirs = config.getActiveAppDirs(targetDir);
  for (const app of appDirs) {
    config.patchProductJson(app.productJson);
  }

  // Also patch vscode/product.json if it exists
  const vscodeProduct = path.join(config.ROOT_DIR, 'vscode', 'product.json');
  if (fs.existsSync(vscodeProduct)) {
    config.patchProductJson(vscodeProduct);
  }

  // 5. Inject Continue AI extension (runtime assets only, no src/)
  if (fs.existsSync(continueInjectedDir)) {
    if (verbose) console.log('[INJECT] Injecting Continue AI extension into active app directories...');
    for (const app of appDirs) {
      const dest = path.join(app.appDir, 'extensions', 'continue');
      syncContinueExtension(continueInjectedDir, dest, verbose);
      if (verbose) console.log(`[INJECTED CONTINUE] ${dest}`);
    }
  }

  // 6. Compile & inject Orchestrator Chat extension (fresh out/src/ + runtime assets only, no src/)
  const orchSource = options.orchSource || path.join(config.USER_HOME, 'AI-Agent-Orchestrator', 'orchestrator-chat-extension');
  if (fs.existsSync(orchSource)) {
    const orchPkgPath = path.join(orchSource, 'package.json');
    if (options.skipCompile !== true && fs.existsSync(orchPkgPath)) {
      const orchPkg = JSON.parse(fs.readFileSync(orchPkgPath, 'utf8'));
      if (orchPkg.scripts && orchPkg.scripts.compile) {
        if (verbose) console.log(`[COMPILE] Running npm run compile in ${orchSource}...`);
        cp.execSync('npm run compile', { cwd: orchSource, stdio: 'pipe' });
      }
    }
    if (verbose) console.log(`[INJECT] Injecting Orchestrator Chat extension from ${orchSource}...`);
    for (const app of appDirs) {
      const dest = path.join(app.appDir, 'extensions', 'orchestrator-chat');
      syncOrchestratorChatExtension(orchSource, dest, verbose);
      if (verbose) console.log(`[INJECTED ORCHESTRATOR] ${dest}`);
    }
  }

  // 7. Inject Vega AI Monitor telemetry extension (runtime assets only, no src/)
  const monitorSource = path.join(config.USER_HOME, 'AI-Agent-Workspace', 'vega-ai-monitor');
  if (fs.existsSync(monitorSource)) {
    const monitorAllowed = ['package.json', 'extension.js', 'sidebar.html', 'icon.svg', 'out', 'resources', 'README.md'];
    if (verbose) console.log(`[INJECT] Injecting Vega AI Monitor extension from ${monitorSource}...`);
    for (const app of appDirs) {
      const dest = path.join(app.appDir, 'extensions', 'vega-ai-monitor');
      syncAllowlistedExtension(monitorSource, dest, monitorAllowed, verbose);
      if (verbose) console.log(`[INJECTED MONITOR] ${dest}`);
    }
  }

  if (verbose) console.log('=== VEGA IDE ASSEMBLY COMPLETE ===');
  return { success: true };
}

if (require.main === module) {
  packageVega().catch(err => {
    console.error('[ERROR] packageVega failed:', err);
    process.exit(1);
  });
}

module.exports = { packageVega };
