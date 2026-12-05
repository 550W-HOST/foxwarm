import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import fs from 'fs-extra';
import { PersistentExecManager, type RunningExecEntry } from './persistentExec';

test('recovered legacy exec stays in the registry until its completion is acknowledged', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-persistent-exec-'));
  t.after(() => fs.remove(root));
  const registryPath = path.join(root, 'running-exec.json');
  const logPath = path.join(root, 'finished.log');
  const entry: RunningExecEntry = {
    id: 'exec_finished_delivery_ack', pid: 99_999_998, sessionId: 'main/test', agentName: 'main', nodeId: 'master',
    command: 'test command', initialCwd: root, logPath, statusPath: `${logPath}.exit.json`, cwdPath: `${logPath}.cwd.txt`,
    startedAt: Date.now(), notifyOnCompletion: true, completionCapability: 'persisted-capability',
  };
  await fs.writeFile(logPath, 'done\n');
  await fs.writeJson(entry.statusPath!, { exitCode: 7, finishedAt: new Date().toISOString() });
  await fs.writeJson(registryPath, { execs: [entry] });
  const attempts: unknown[] = [];
  for (const accept of [false, true]) {
    const manager = new PersistentExecManager({
      registryPath, getDefaultCwd: () => root, getExecTempDir: () => root,
      completionDispatcher: async (delivered, status) => {
        attempts.push([delivered.id, delivered.completionCapability, status.exitCode]);
        if (!accept) throw new Error('master did not acknowledge completion');
      },
    });
    try {
      await manager.initialize();
      const persisted = await fs.readJson(registryPath);
      assert.deepEqual(persisted.execs.map((value: RunningExecEntry) => value.id), accept ? [] : [entry.id]);
    } finally {
      await manager.shutdown();
    }
  }
  assert.deepEqual(attempts, Array.from({ length: 2 }, () => [entry.id, entry.completionCapability, 7]));
});
