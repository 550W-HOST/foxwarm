'use strict';
require('./test/test-process-env.cjs').initializeTestEnvironment();

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

async function until(probe, message) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (probe()) return;
    await delay(25);
  }
  assert.fail(message());
}

function running(pid) {
  try {
    return !fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].startsWith('Z');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}

test('source package launch owns Main through parent loss and preserves the active PID on a refused launch', {
  skip: process.platform !== 'linux', timeout: 25_000,
}, async t => {
  const output = path.join(__dirname, '../runtime/current');
  assert(fs.existsSync(path.join(output, 'Foxwarm.dll')), 'Run npm run build before source-entry tests.');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-entry-'));
  const app = path.join(root, 'app with spaces');
  const temp = path.join(root, 'temporary directory '.repeat(6));
  for (const dir of ['scripts', 'runtime', 'data/state']) fs.mkdirSync(path.join(app, dir), { recursive: true });
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(app, 'package.json'), '{"main":"scripts/main.js"}');
  for (const file of ['main.js', 'core-executable.js']) fs.copyFileSync(path.join(__dirname, file), path.join(app, 'scripts', file));
  fs.symlinkSync(output, path.join(app, 'runtime/current'), 'dir');
  fs.writeFileSync(path.join(app, 'data_dir'), 'data\n');
  fs.writeFileSync(path.join(app, 'data/state/config.yaml'), 'vector: false\nbot: {enableWebUI: false, enableTrigger: false}\n');
  const children = [];
  t.after(async () => {
    for (const { child, exit } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exit;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const pidFile = path.join(app, 'foxwarm.pid');
  function launch() {
    const child = spawn(process.execPath, [app], {
      cwd: root,
      env: { ...process.env, FOXWARM_DATA_DIR: '', FOXWARM_AGENTS_DIR: '',
        FOXWARM_SYNC_FILE_LOG: '0', FOXWARM_NO_CONSOLE_LOG: '', TMPDIR: temp },
    });
    let text = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { text += chunk; });
    const instance = { child, exit: once(child, 'exit'), text: () => text };
    children.push(instance);
    return instance;
  }
  async function ready(instance) {
    await until(() => {
      assert.equal(instance.child.exitCode, null, instance.text());
      return instance.text().includes('Main started without HTTP');
    }, () => instance.text() || 'Main did not report readiness.');
    return Number(fs.readFileSync(pidFile, 'utf8'));
  }
  const first = launch();
  const pid = await ready(first);
  assert(running(pid));
  assert.equal(fs.readFileSync(path.join(app, 'data/state/main.lock'), 'utf8'), `${pid}\n`);
  const refused = launch();
  assert.deepEqual(await refused.exit, [1, null], refused.text());
  assert.equal(Number(fs.readFileSync(pidFile, 'utf8')), pid);
  first.child.kill('SIGKILL');
  assert.deepEqual(await first.exit, [null, 'SIGKILL']);
  await until(() => !running(pid), () => 'Managed Main survived loss of the source launcher.');
  const replacement = launch();
  await ready(replacement);
  replacement.child.kill('SIGTERM');
  assert.deepEqual(await replacement.exit, [0, null], replacement.text());
  assert(!fs.existsSync(pidFile));
});
