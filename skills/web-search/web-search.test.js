'use strict';
require('../../scripts/test/test-process-env.cjs').initializeTestEnvironment();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
// The helper eagerly reads its module-relative .env on import. Load a copied
// module inside owned data rather than reading an installation's configuration.
const fixtureRoot = path.join(process.env.FOXWARM_DATA_DIR, 'web-search-fixture');
const fixtureScript = path.join(fixtureRoot, 'skills/web-search/web-search.js');
fs.mkdirSync(path.dirname(fixtureScript), { recursive: true });
fs.copyFileSync(path.join(__dirname, 'web-search.js'), fixtureScript);
fs.symlinkSync(path.resolve(__dirname, '../../node_modules'), path.join(fixtureRoot, 'node_modules'), 'dir');

test('raw models reader skips virtual providers and discovers concrete GPT leaves only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxwarm-web-search-models-'));
  const modelsPath = path.join(dir, 'models.yaml');
  try {
    fs.writeFileSync(modelsPath, `
default: sticky
providers:
  concrete:
    providerType: openai-completions
    baseUrl: https://example.test/v1
    apiKey: usable-test-key
    models: [gpt-5.6-sol]
  sticky:
    providerType: session-hash
    targets: [concrete/gpt-5.6-sol]
  fallback:
    providerType: failover
    targets: [concrete/gpt-5.6-sol, other/gpt-5.6-terra]
`, 'utf8');

    const output = execFileSync(process.execPath, [fixtureScript, '--list-gpt-models', '--models-config', modelsPath], { encoding: 'utf8' });
    assert.match(output, /concrete\/gpt-5\.6-sol/);
    assert.doesNotMatch(output, /usable-test-key|sticky\/|fallback\//);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
