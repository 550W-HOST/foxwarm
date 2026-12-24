import testEnvironment from '../../scripts/test/test-process-env.cjs';
testEnvironment.initializeTestEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The `/node/source.tar.gz` payload of managed Main (NodeBootstrap.Sources plus the sandbox start script).
const NODE_SOURCE_FILES = ['packages/shared', 'packages/cli-node', 'packages/cli-node-runtime', 'scripts/start-sandbox-node.sh'];
const NODE_SOURCE_TAR_EXCLUDES = ['packages/shared/node_modules', 'packages/cli-node/node_modules', 'packages/cli-node-runtime/node_modules'];

const shellQuote = value => `'${value.replace(/'/g, `'"'"'`)}'`;

// The literal commands managed Main returns for these options (NodeBootstrap.Commands without a launch
// profile): download a template and pipe it to bash with quoted host, credential, Node ID and directory.
function buildNodeBootstrapCommands({ baseUrl, pairingToken, authToken, nodeId, installDir }) {
  const download = name => `curl -fsSL ${shellQuote(`${baseUrl}/node/${name}`)} | bash -s --`;
  const args = ` --host=${shellQuote(baseUrl)}`
    + (authToken ? ` --auth-token=${shellQuote(authToken)}` : ` --pairing=${shellQuote(pairingToken)}`)
    + ` --node-id=${shellQuote(nodeId)}`;
  const linuxDir = installDir ?? '~/foxwarm-node';
  return {
    bareMetal: `${download('run.sh')} --dir=${shellQuote(linuxDir)}${args}`,
    bareMetalInstall: `${download('run.sh')} --dir=${shellQuote(linuxDir)}${args} --install`,
    docker: `${download('run-docker.sh')}${args}`,
    interactive: `${download('run-interactive.sh')}${args}`,
  };
}

const execFileAsync = promisify(execFile);
const RUN_SH = path.resolve(__dirname, '../../templates/node/run.sh');

async function writeExecutable(filePath, content) {
  await fs.writeFile(filePath, content, { mode: 0o755 });
}

async function makeFixture(options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-run-sh-'));
  const bin = path.join(root, 'bin');
  const calls = path.join(root, 'calls');
  await fs.ensureDir(bin);
  await fs.ensureDir(calls);

  // Exercise retained non-native delivery regardless of the test host architecture.
  await writeExecutable(path.join(bin, 'uname'), '#!/bin/sh\necho Darwin\n');
  await writeExecutable(path.join(bin, 'curl'), '#!/bin/sh\nexit 0\n');
  await writeExecutable(path.join(bin, 'tar'), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-C" ]; then shift; target="$1"; fi
  shift
done
mkdir -p "$target/packages/cli-node/dist"
: > "$target/packages/cli-node/dist/client.bundle.js"
: > "$target/packages/cli-node/dist/tui.bundle.js"
`);

  if (options.userSystemd) {
    await writeExecutable(path.join(bin, 'id'), `#!/bin/sh
case "\${1-}" in
  -u) echo 1000 ;;
  -un) echo tester ;;
  *) echo tester ;;
esac
`);
    await writeExecutable(path.join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n');
    await writeExecutable(path.join(bin, 'loginctl'), `#!/bin/sh
case "$1" in show-user) echo yes ;; esac
exit 0
`);
  }

  if (options.isolatedPath) {
    const commands = ['awk', 'cat', 'chmod', 'cksum', 'cp', 'gzip', 'hostname', 'mkdir', 'nohup', 'rm', 'sed', 'sleep'];
    for (const command of commands) {
      const real = (process.env.PATH || '').split(path.delimiter)
        .map(dir => path.resolve(dir, command)).find(candidate => fs.existsSync(candidate));
      assert.ok(real, `missing test utility ${command}`);
      await fs.symlink(real, path.join(bin, command));
    }
  }

  const runtimeDir = path.join(root, 'runtime');
  await fs.mkdir(runtimeDir, { mode: 0o700 });
  const env = {
    ...process.env,
    PATH: options.isolatedPath ? bin : `${bin}:${process.env.PATH}`,
    MOCK_CALLS: calls,
    HOME: path.join(root, 'home with spaces'),
    XDG_CONFIG_HOME: path.join(root, 'config with spaces'),
    XDG_RUNTIME_DIR: runtimeDir,
    USER: 'tester',
  };

  return { root, bin, calls, env };
}

async function runScript(args, env) {
  return execFileAsync('/bin/sh', [RUN_SH, ...args], { env, timeout: 15_000 });
}

test('generated pairing and token commands reach the real Linux, systemd, interactive and Docker consumers', async () => {
  const fixture = await makeFixture({ userSystemd: true });
  const templateDir = path.resolve(__dirname, '../../templates/node');
  const host = "https://example.invalid/deploy'path/$literal";
  const token = "fixture'token/$literal";
  try {
    // Only external effects are stubbed: generated commands download the actual
    // launchers, which prepare files and call the client/service/container boundary.
    await writeExecutable(path.join(fixture.bin, 'curl'), `#!/bin/sh
out=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) out=$2; shift 2 ;; http*) url=$1; shift ;; *) shift ;; esac
done
case "$url" in
  */source.tar.gz) exit 0 ;;
  *) file="$TEMPLATE_DIR/\${url##*/}" ;;
esac
if [ -n "$out" ]; then cp "$file" "$out"; else cat "$file"; fi
`);
    await writeExecutable(path.join(fixture.bin, 'node'), '#!/bin/sh\nprintf "%s\\0" "$@" > "$MOCK_CALLS/node"\nprintf "%s\\0" "$FOXWARM_NODE_LAUNCH_METHOD" "$FOXWARM_NODE_LAUNCH_DIR" "$FOXWARM_NODE_LAUNCH_SERVICE_SCOPE" > "$MOCK_CALLS/launch"\n');
    await writeExecutable(path.join(fixture.bin, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$MOCK_CALLS/docker"\n');
    const env = { ...fixture.env, TEMPLATE_DIR: templateDir };
    for (const authToken of [undefined, token]) {
      const mode = authToken ? 'direct' : 'pairing';
      const installDir = path.join(fixture.root, `${mode} install's $literal`);
      const commands = buildNodeBootstrapCommands({ baseUrl: host, pairingToken: token, authToken, nodeId: 'generated-node', installDir });
      const assertClientArgs = async () => {
        const args = (await fs.readFile(path.join(fixture.calls, 'node'), 'utf8')).split('\0');
        assert.ok(args.includes(host));
        assert.ok(args.includes('generated-node'));
        assert.ok(args.includes(authToken ? '--auth-token' : '--token'));
        assert.ok(!args.includes(authToken ? '--token' : '--auth-token'));
        assert.ok(args.includes(token));
      };
      for (const method of ['bareMetal', 'bareMetalInstall', 'interactive', 'docker']) {
        const cwd = path.join(fixture.root, `${mode}-${method}`);
        await fs.ensureDir(cwd);
        await execFileAsync('/bin/sh', ['-c', commands[method]], { cwd, env, timeout: 5000 });
        if (method === 'bareMetalInstall') {
          const unit = await fs.readFile(path.join(installDir, 'systemd/foxwarm-node-generated-node.service'), 'utf8');
          assert.ok(unit.includes('run-node-client.sh'));
          await execFileAsync('/bin/sh', [path.join(installDir, 'run-node-client.sh')], { env, timeout: 5000 });
          await assertClientArgs();
        } else if (method === 'docker') {
          const envFile = await fs.readFile(path.join(cwd, '.env'), 'utf8');
          assert.ok(envFile.includes(`NODE_AUTH_TOKEN='${authToken ? "fixture\\'token/$literal" : ''}'`));
          assert.ok(envFile.includes(`NODE_PAIRING_TOKEN='${authToken ? '' : "fixture\\'token/$literal"}'`));
          assert.equal((await fs.stat(path.join(cwd, '.env'))).mode & 0o077, 0);
        } else await assertClientArgs();
        if (method === 'docker') {
          const envFile = await fs.readFile(path.join(cwd, '.env'), 'utf8');
          assert.ok(envFile.includes(`NODE_LAUNCH_DIR='${cwd}'`));
          assert.match(await fs.readFile(path.join(fixture.calls, 'docker'), 'utf8'), /--env-file \.\/\.env -f \.\/docker-compose.yaml up -d --build/);
        } else {
          const launch = (await fs.readFile(path.join(fixture.calls, 'launch'), 'utf8')).split('\0');
          assert.equal(launch[0], method);
          assert.equal(launch[1], method === 'interactive' ? cwd : installDir);
          if (method === 'bareMetalInstall') assert.equal(launch[2], 'user');
        }
      }
    }
  } finally { await fs.remove(fixture.root); }
});

test('Docker Node startup skips global token-file wait with credentials or direct auth', async () => {
  const fixture = await makeFixture();
  const launcher = path.resolve(__dirname, '../../scripts/start-sandbox-node.sh');
  try {
    await writeExecutable(path.join(fixture.bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$MOCK_CALLS/node"\n');
    const credentials = path.join(fixture.root, 'node-credentials.json');
    await fs.writeJson(credentials, { nodeId: 'fixture-node', authToken: 'old' });
    const env = {
      ...fixture.env, NODE_URL: 'https://example.invalid/fox', NODE_ID: 'fixture-node',
      NODE_TOKEN_FILE: path.join(fixture.root, 'no-global-token'), NODE_CREDENTIALS_FILE: credentials,
      NODE_TOKEN: '', NODE_AUTH_TOKEN: '',
    };
    await execFileAsync('/bin/sh', [launcher], { env, timeout: 2000 });
    assert.doesNotMatch(await fs.readFile(path.join(fixture.calls, 'node'), 'utf8'), /--token\n/);
    await fs.remove(credentials);
    await execFileAsync('/bin/sh', [launcher], { env: { ...env, NODE_AUTH_TOKEN: 'new-direct-token' }, timeout: 2000 });
    assert.match(await fs.readFile(path.join(fixture.calls, 'node'), 'utf8'), /--auth-token\nnew-direct-token/);
  } finally {
    await fs.remove(fixture.root);
  }
});

test('run.sh starts the real prebuilt node bundle from a clean source archive without host node_modules', async () => {
  const fixture = await makeFixture({ isolatedPath: true });
  const installDir = path.join(fixture.root, 'clean distribution');
  const archivePath = path.join(fixture.root, 'source.tar.gz');
  const repoRoot = path.resolve(__dirname, '../..');
  let nodePid;
  let server;
  let pairingRequest;
  try {
    await execFileAsync('tar', [
      '-czf', archivePath,
      ...NODE_SOURCE_TAR_EXCLUDES.map(relPath => `--exclude=${relPath}`),
      ...NODE_SOURCE_FILES,
    ], { cwd: repoRoot });
    const archiveListing = (await execFileAsync('tar', ['-tzf', archivePath])).stdout;
    assert.doesNotMatch(archiveListing, /node_modules/);

    for (const command of ['curl', 'tar', 'node']) {
      await fs.remove(path.join(fixture.bin, command));
    }
    const realCurl = ['/usr/bin/curl', '/bin/curl'].find(candidate => fs.existsSync(candidate));
    const realTar = ['/usr/bin/tar', '/bin/tar'].find(candidate => fs.existsSync(candidate));
    assert.ok(realCurl, 'curl is required for the clean distribution test');
    assert.ok(realTar, 'tar is required for the clean distribution test');
    await fs.symlink(realCurl, path.join(fixture.bin, 'curl'));
    await fs.symlink(realTar, path.join(fixture.bin, 'tar'));
    await fs.symlink(process.execPath, path.join(fixture.bin, 'node'));

    server = http.createServer((req, res) => {
      if (req.url === '/node/source.tar.gz') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/gzip');
        fs.createReadStream(archivePath).pipe(res);
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    server.on('upgrade', (request, socket) => {
      pairingRequest = request.url;
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await runScript([
      `--dir=${installDir}`,
      `--host=http://127.0.0.1:${port}`,
      '--pairing=TOKEN',
      '--node-id=clean-bundle-node',
      '--detach',
    ], { ...fixture.env, NODE_PATH: '' });

    nodePid = Number((await fs.readFile(path.join(installDir, 'data/node.pid'), 'utf8')).trim());
    assert.ok(Number.isInteger(nodePid) && nodePid > 0);
    process.kill(nodePid, 0);
    assert.equal(pairingRequest, '/node_ws?token=TOKEN');
  } finally {
    if (nodePid) {
      try { process.kill(nodePid, 'SIGTERM'); } catch {}
    }
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    await fs.remove(fixture.root);
  }
});

for (const status of ['200', '404', '503']) {
  test(`Apple Silicon native bootstrap handles package HTTP ${status}`, async () => {
    const fixture = await makeFixture();
    const install = path.join(fixture.env.HOME, 'foxwarm-node');
    try {
      await fs.ensureDir(fixture.env.HOME);
      await writeExecutable(path.join(fixture.bin, 'uname'), '#!/bin/sh\ncase "$1" in -s) echo Darwin;; -m) echo arm64;; esac\n');
      await writeExecutable(path.join(fixture.bin, 'curl'), `#!/bin/sh
case "$*" in
  *NATIVE_CLI_OSX_URL*)
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "-o" ]; then shift; : > "$1"; fi
      shift
    done
    printf '${status}'
    ;;
  *) exit 0 ;;
esac
`);
      await writeExecutable(path.join(fixture.bin, 'tar'), `#!/bin/sh
native=0
case "$*" in *native-cli-node.tar.gz*) native=1;; esac
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-C" ]; then shift; target="$1"; fi
  shift
done
if [ "$native" = 1 ]; then
  mkdir -p "$target/native-cli-node-osx-arm64"
  printf '#!/bin/sh\\nexit 0\\n' > "$target/native-cli-node-osx-arm64/Foxwarm.CliNode"
  chmod +x "$target/native-cli-node-osx-arm64/Foxwarm.CliNode"
else
  mkdir -p "$target/packages/cli-node/dist"
  : > "$target/packages/cli-node/dist/client.bundle.js"
fi
`);
      const args = ['--dir=~/foxwarm-node', '--host=http://master/base', '--auth-token=direct token', '--node-id=apple', '--prepare-only'];
      if (status === '503') {
        await assert.rejects(runScript(args, fixture.env), (error) => {
          assert.equal(error.code, 1);
          return true;
        });
        assert.equal(await fs.pathExists(path.join(install, 'run-node-client.sh')), false);
      } else {
        await runScript(args, fixture.env);
        const launcher = await fs.readFile(path.join(install, 'run-node-client.sh'), 'utf8');
        assert.equal(launcher.includes('native-cli-node-osx-arm64/Foxwarm.CliNode'), status === '200');
        assert.equal(launcher.includes('client.bundle.js'), status === '404');
        assert.match(launcher, /--auth-token 'direct token'/);
      }
    } finally {
      await fs.remove(fixture.root);
    }
  });
}

for (const [label, uname, url, dir] of [
  ['Linux x64', 'Linux/x86_64', '__FOXWARM_NATIVE_CLI_URL__', 'native-cli-node-linux-x64'],
  ['Apple Silicon', 'Darwin/arm64', '__FOXWARM_NATIVE_CLI_OSX_URL__', 'native-cli-node-osx-arm64'],
]) {
  test(`${label} rerun reuses the native client only when the sidecar names the archive it came from`, async () => {
    const fixture = await makeFixture();
    const sidecar = path.join(fixture.root, 'sidecar');
    const archive = path.join(fixture.root, 'archive');
    const downloads = path.join(fixture.root, 'downloads');
    try {
      await fs.ensureDir(fixture.env.HOME);
      const [system, machine] = uname.split('/');
      await writeExecutable(path.join(fixture.bin, 'uname'), `#!/bin/sh\ncase "$1" in -s) echo ${system};; -m) echo ${machine};; esac\n`);
      // The template is unrendered, so the channel URL is its placeholder.
      await writeExecutable(path.join(fixture.bin, 'curl'), `#!/bin/sh
out=; url=
while [ "$#" -gt 0 ]; do case "$1" in -o) out=$2; shift 2 ;; -w) shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
case "$url" in
  ${url}.sha256) [ -f ${shellQuote(sidecar)} ] && cat ${shellQuote(sidecar)} || exit 22 ;;
  ${url}) echo "$url" >> ${shellQuote(downloads)}; cat ${shellQuote(archive)} > "$out"; printf 200 ;;
  *) exit 22 ;;
esac
`);
      await writeExecutable(path.join(fixture.bin, 'tar'), `#!/bin/sh
while [ "$#" -gt 0 ]; do if [ "$1" = "-C" ]; then shift; target="$1"; fi; shift; done
mkdir -p "$target/${dir}"
printf '#!/bin/sh\\nexit 0\\n' > "$target/${dir}/Foxwarm.CliNode"
chmod +x "$target/${dir}/Foxwarm.CliNode"
`);
      const args = ['--dir=~/foxwarm-node', '--host=http://master/base', '--auth-token=direct', '--node-id=rerun', '--prepare-only'];
      const run = async () => {
        await fs.remove(downloads);
        const { stdout } = await runScript(args, fixture.env);
        const launcher = await fs.readFile(path.join(fixture.env.HOME, 'foxwarm-node/run-node-client.sh'), 'utf8');
        assert.ok(launcher.includes(`${dir}/Foxwarm.CliNode`), launcher);
        return { downloaded: await fs.pathExists(downloads), stdout };
      };
      const publish = async (content, named = content) => {
        await fs.writeFile(archive, content);
        await fs.writeFile(sidecar, createHash('sha256').update(named).digest('hex') + '  native-cli-node-latest-v3.tar.gz\n');
      };
      await publish('release one');
      assert.equal((await run()).downloaded, true, 'first setup downloads');
      const reused = await run();
      assert.equal(reused.downloaded, false, 'the same archive is reused');
      assert.match(reused.stdout, /node client is up to date/);
      // The sidecar already names a new archive while the old one is still served: the recorded
      // digest is the old archive's, so the next run downloads the new one rather than skipping.
      await publish('release one', 'release two');
      assert.equal((await run()).downloaded, true);
      await publish('release two');
      assert.equal((await run()).downloaded, true, 'the archive the sidecar names is downloaded');
      assert.equal((await run()).downloaded, false);
      // An unreadable or malformed sidecar, or a failing SHA-256 tool, means a download every time.
      await fs.writeFile(sidecar, 'abc123  native-cli-node-latest-v3.tar.gz\n');
      assert.equal((await run()).downloaded, true);
      assert.equal((await run()).downloaded, true);
      await fs.remove(sidecar);
      assert.equal((await run()).downloaded, true);
      // A download whose digest can't be computed records none, so later runs download too.
      await writeExecutable(path.join(fixture.bin, 'sha256sum'), '#!/bin/sh\nexit 1\n');
      await publish('release three');
      assert.equal((await run()).downloaded, true);
      assert.equal((await run()).downloaded, true);
    } finally {
      await fs.remove(fixture.root);
    }
  });
}
