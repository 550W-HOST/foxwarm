import assert from 'assert';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import test from 'node:test';
import { loadNodePtyService } from './nodePtyService';

test('node PTY close ends a real interactive shell that ignores SIGHUP', async () => {
  if (globalThis.process.platform === 'win32' || !await fs.pathExists('/bin/bash')) return;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-node-pty-hup-'));
  const home = path.join(root, 'home');
  await fs.ensureDir(home);
  // A user shell configuration may ignore hangup; bash can also drop one that arrives during PROMPT_COMMAND.
  await fs.writeFile(path.join(home, '.bashrc'), "trap '' HUP\n");
  const previous = { HOME: process.env.HOME, FOXWARM_NODE_PTY_SHELL: process.env.FOXWARM_NODE_PTY_SHELL };
  Object.assign(process.env, { HOME: home, FOXWARM_NODE_PTY_SHELL: '/bin/bash' });
  let output = '';
  let marker: () => void;
  const ready = new Promise<void>((resolve) => { marker = resolve; });
  const loaded = loadNodePtyService({ stateDir: root, emitEvent: (event) => {
    if (event.type !== 'output') return;
    output += event.data;
    if (output.includes('HUP-IGNORED-READY')) marker();
  } });
  assert.ok(loaded.service, String(loaded.error));
  const service = loaded.service;
  try {
    const { terminal } = await service.execute('create', { cwd: root });
    await service.execute('attach', { terminalId: terminal.id });
    await service.execute('input', { terminalId: terminal.id, data: "printf 'HUP-IGNORED-%s\\n' READY\n" });
    await ready;
    await service.execute('close', { terminalId: terminal.id });
    assert.throws(() => process.kill(terminal.pid, 0), { code: 'ESRCH' });
  } finally {
    await service.dispose();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.remove(root);
  }
});
