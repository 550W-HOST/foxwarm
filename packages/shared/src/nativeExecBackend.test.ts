import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import fs from 'fs-extra';
import { PersistentExecManager } from './persistentExec';

function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

test('Windows PowerShell captures Unicode script, host and native output with UTF-8 cwd and exit sidecars', { skip: process.platform !== 'win32' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-powershell-capture-'));
  const cwd = path.join(root, '中文 目录');
  const finalCwd = path.join(root, '最终 目录');
  const nativeScript = path.join(cwd, '原生 输出.js');
  const manager = new PersistentExecManager({ getDefaultCwd: () => cwd, getExecTempDir: () => path.join(root, 'exec') });
  try {
    await fs.ensureDir(cwd);
    await fs.ensureDir(finalCwd);
    await fs.writeFile(nativeScript, `process.stdout.write('native stdout 中文\\n'); process.stderr.write('native stderr 中文\\n'); process.exitCode = 7;`, 'utf8');
    const entry = await manager.startPersistentExec({ command: [
      "Write-Output 'success 中文'",
      "Write-Host 'host 中文'",
      "[Console]::Out.WriteLine('console stdout 中文')",
      "[Console]::Error.WriteLine('console stderr 中文')",
      "Write-Warning 'warning 中文'",
      `& $env:FOXWARM_EXEC_NODE_PATH ${psLiteral(nativeScript)}`,
      `Set-Location -LiteralPath ${psLiteral(finalCwd)}`,
    ].join('\r\n') });
    const status = await manager.waitForExecCompletion(entry.id, 10_000);
    assert.ok(status);
    assert.equal(status.exitCode, 7);
    assert.equal(await manager.readFinishedExecWorkingDirectory(entry), finalCwd);
    const capture = await fs.readFile(entry.logPath, 'utf8');
    for (const expected of ['success 中文', 'host 中文', 'console stdout 中文', 'console stderr 中文', 'warning 中文', 'native stdout 中文', 'native stderr 中文']) {
      assert.ok(capture.includes(expected), `Missing captured text: ${expected}`);
    }
    assert.doesNotMatch(capture, /Transcript|transcript|Windows PowerShell|#< CLIXML|\uFFFD/);
    const display = await manager.buildForegroundExecResult(entry, status);
    const data = await manager.buildProgrammaticExecResult(entry, status, display);
    assert.equal(data.content, capture);
    assert.equal(data.truncated, false);
    assert.match(display, /Exit code: 7/);
    // Both generated scripts must be decodable by Windows PowerShell 5.1,
    // independently of the system ANSI code page. Sidecars use UTF-8 without BOM.
    for (const suffix of ['.command.ps1', '.user.ps1']) {
      const bytes = await fs.readFile(path.join(path.dirname(entry.logPath), `${entry.id}${suffix}`));
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    }
    assert.equal(await fs.readFile(entry.cwdPath!, 'utf8'), finalCwd);
    assert.equal(JSON.parse(await fs.readFile(entry.statusPath!, 'utf8')).exitCode, 7);
    await manager.finalizeForegroundExec(entry.id);

  } finally {
    await manager.shutdown();
    await fs.remove(root);
  }
});

test('a shell ended by a signal records 128 + the signal number instead of success', { skip: process.platform === 'win32' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-signal-exit-'));
  const manager = new PersistentExecManager({ getDefaultCwd: () => root, getExecTempDir: () => path.join(root, 'exec') });
  try {
    for (const [signal, exitCode] of [['TERM', 143], ['INT', 130], ['HUP', 129]] as const) {
      const entry = await manager.startPersistentExec({ command: `kill -${signal} $$\nsleep 5` });
      const status = await manager.waitForExecCompletion(entry.id, 10_000);
      assert.equal(status?.exitCode, exitCode, signal);
      await manager.finalizeForegroundExec(entry.id);
    }
    // A stop signals the whole process group while the shell waits for a child.
    const ready = path.join(root, 'ready');
    // The child reports ready itself: a signal sent between bash forking it and its exec is lost on
    // the child, and bash then runs its trap only after the child ends.
    const entry = await manager.startPersistentExec({ command: `sh -c 'touch "$0"; exec sleep 30' '${ready}'\ntrue` });
    while (!await fs.pathExists(ready)) await new Promise(resolve => setTimeout(resolve, 20));
    process.kill(-entry.pid!, 'SIGTERM');
    const status = await manager.waitForExecCompletion(entry.id, 10_000);
    assert.equal(status?.exitCode, 143);
    await manager.finalizeForegroundExec(entry.id);
  } finally {
    await manager.shutdown();
    await fs.remove(root);
  }
});
