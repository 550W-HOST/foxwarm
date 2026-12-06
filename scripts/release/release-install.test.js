'use strict';
require('../test/test-process-env.cjs').initializeTestEnvironment();

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// Real installer and controls with a small process in place of Main. The release workflow
// separately qualifies the same entry points against each platform's delivered binary.
test('blocked upgrade keeps the running release; successful upgrade retains data and ownership', {
  skip: process.platform !== 'linux' || spawnSync('tmux', ['-V']).status !== 0,
}, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-release-'));
  const install = path.join(root, 'foxwarm');
  const env = { ...process.env, TMUX_TMPDIR: root, FOXWARM_TMUX_SESSION: 'release-fixture' };
  delete env.TMUX;
  delete env.FOXWARM_DATA_DIR;
  const run = (command, args) => spawnSync(command, args, { cwd: root, env, encoding: 'utf8', timeout: 30000 });
  const control = (...args) => run(path.join(install, 'foxwarmctl'), args);
  const tmux = (...args) => run('tmux', args);
  const ok = result => assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  t.after(() => {
    if (fs.existsSync(path.join(install, 'foxwarmctl'))) control('stop');
    tmux('kill-server');
    fs.rmSync(root, { recursive: true, force: true });
  });
  function makePackage(version) {
    const name = `foxwarm-${version}-linux-x64`;
    const source = path.join(root, name);
    fs.mkdirSync(path.join(source, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(source, 'templates/config.example.yaml'), 'vector: false\n');
    fs.copyFileSync(path.join(__dirname, 'foxwarmctl'), path.join(source, 'foxwarmctl'));
    fs.writeFileSync(path.join(source, 'release.json'), JSON.stringify({
      version, target: 'linux-x64-native', kind: 'server', rid: 'linux-x64',
      native: true, selfContained: true, asset: 'foxwarm-linux-x64-native.tar.gz',
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(source, 'Foxwarm'), `#!/bin/bash
root="$2"; shift 2
if [ "$1" = --inspect-upgrade ]; then
  [ ! -e "$root/blocked" ]; exit
fi
echo $$ > "$root/main.pid"
echo 'Main HTTP listening: http://0.0.0.0:3001'
trap 'exit 0' TERM
while :; do sleep .1; done
`, { mode: 0o755 });
    const file = path.join(root, `${name}.tar.gz`);
    execFileSync('tar', ['-czf', file, '-C', root, name]);
    return file;
  }
  const selected = () => fs.readlinkSync(path.join(install, 'runtime/current'));
  const pid = () => Number(fs.readFileSync(path.join(install, 'main.pid'), 'utf8'));
  ok(run('/bin/bash', [path.resolve(__dirname, '../../install-foxwarm.sh'), '--dir', install,
    '--package', makePackage('0.9.0'), '--no-start']));
  const data = fs.readFileSync(path.join(install, 'data_dir'), 'utf8').trim();
  const config = path.join(data, 'state/config.yaml');
  const original = 'vector: false\nbot: {httpHost: 127.0.0.1, httpPort: 32361}\n';
  fs.writeFileSync(config, original);
  ok(control('start'));
  const first = pid();
  ok(tmux('new-window', '-d', '-t', '=release-fixture', '-n', 'unrelated', 'sleep 60'));
  fs.writeFileSync(path.join(install, 'blocked'), '');
  const update = makePackage('0.9.1');
  assert.equal(control('update', '--package', update).status, 1);
  assert.equal(selected(), '0.9.0');
  assert.equal(pid(), first);
  process.kill(first, 0);
  fs.rmSync(path.join(install, 'blocked'));
  ok(control('update', '--package', update));
  assert.equal(selected(), '0.9.1');
  assert.notEqual(pid(), first);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  ok(control('stop'));
  ok(tmux('list-panes', '-t', '=release-fixture:=unrelated'));
});
