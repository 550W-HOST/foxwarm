require('../../../scripts/test/test-process-env.cjs').initializeTestEnvironment();
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { copyFileSync, constants, statSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Monty } = require('@pydantic/monty');

function plain(value) {
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]));
  if (Array.isArray(value)) return value.map(plain);
  return value;
}

async function run(args, tools) {
  const source = await fs.readFile(path.join(__dirname, '../examples/development_workflow.py'), 'utf8');
  const pool = await Monty.create({ minProcesses: 1, maxProcesses: 1 });
  const session = await pool.checkout({ limits: { maxMemory: 64 * 1024 * 1024, maxDurationSecs: 5 } });
  try {
    return plain(await session.feedRun(`${source}\nmain(args)`, {
      inputs: { args },
      externalLookup: { call_tool: descriptor => tools(plain(descriptor)) },
    }));
  } finally {
    await session.close();
    await pool.close();
  }
}

test('ToolScript prepares a workspace and delivers committed Git changes under Monty', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'node-workflow-monty-'));
  try {
    const source = path.join(root, 'source');
    const workDir = path.join(root, 'worker');
    const artifactDir = path.join(root, 'artifacts');
    const nodeId = 'fixture/build';
    const git = (directory, ...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
    const gitIdentity = { name: 'Fixture Developer', email: 'developer@example.invalid' };
    await fs.mkdir(source);
    await fs.mkdir(artifactDir);
    git(source, 'init', '--quiet');
    git(source, 'config', 'user.name', gitIdentity.name);
    git(source, 'config', 'user.email', gitIdentity.email);
    await fs.writeFile(path.join(source, 'file'), 'base\n');
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'Fixture base');
    const base = git(source, 'rev-parse', 'HEAD');
    const bundle = path.join(root, 'source.bundle');
    git(source, 'bundle', 'create', bundle, 'HEAD');

    const tools = ({ source, name, nodeId: target, args }) => {
      if (name === 'copy_between_nodes' && source === 'builtin') {
        copyFileSync(args.sourcePath, args.targetPath, constants.COPYFILE_EXCL);
        return { bytes: statSync(args.targetPath).size };
      }
      assert.equal(source, 'node');
      assert.equal(target, nodeId);
      assert.equal(name, 'exec');
      const content = execFileSync('/bin/sh', ['-c', args.command], { cwd: args.cwd, encoding: 'utf8' });
      return { status: 'completed', exitCode: 0, content, truncated: false };
    };
    const prepare = await run({ phase: 'prepare', nodeId, workDir, tempDir: root, base, gitIdentity,
      sourceNode: 'master', sourceBundle: bundle, bundlePath: path.join(root, 'transferred.bundle') }, tools);
    assert.equal(prepare.status, 'completed', JSON.stringify(prepare));
    assert.equal(git(workDir, 'rev-parse', 'HEAD'), base);

    const snapshotArgs = { phase: 'snapshot', nodeId, workDir, tempDir: root, base };
    const unchanged = await run(snapshotArgs, tools);
    assert.equal(unchanged.data.bundlePath, null);
    await fs.writeFile(path.join(workDir, 'file'), 'deliver this\n');
    git(workDir, 'commit', '--quiet', '-am', 'Change fixture');
    await fs.writeFile(path.join(workDir, 'file'), 'uncommitted\n');
    const snapshot = await run(snapshotArgs, tools);
    assert.equal(snapshot.status, 'completed', JSON.stringify(snapshot));
    assert.match(snapshot.data.dirtyStatus, /file\0/);

    const received = await run({ phase: 'receive', snapshot, targetNode: 'master', artifactDir }, tools);
    assert.equal(received.status, 'completed', JSON.stringify(received));
    git(source, 'fetch', '--quiet', path.join(artifactDir, 'commits.bundle'), 'HEAD');
    assert.equal(git(source, 'show', 'FETCH_HEAD:file'), 'deliver this');
    assert.equal(git(source, 'rev-parse', 'HEAD'), base);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
