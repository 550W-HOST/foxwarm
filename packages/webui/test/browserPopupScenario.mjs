// Shared real toolbar-popup scenario for the served Chrome and Firefox Browser Node packages:
// unsubmitted connection fields across popup close/reopen, pairing, clearing, Forget, target
// changes and overflow-free layout with long sharing and confirmation content. Each engine's
// e2e entry supplies a driver for its actual popup; Main, profiles and ports are owned.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHostFixture, until } from './mainHostFixture.mjs';
import { functionCall } from './ctlModelCalls.mjs';

const LONG = 'deliberately-long-segment-for-popup-layout-'.repeat(4);

export async function createPopupHarness(name) {
  const fixture = await createHostFixture(name, {
    ...(process.env.FOXWARM_PUBLISHED_CORE
      ? { corePath: join(process.env.FOXWARM_PUBLISHED_CORE, 'Foxwarm.dll') }
      : {}),
  });
  const scripts = new Map(),
    rounds = new Map(),
    failures = [];
  const peer = createServer(async (request, response) => {
    if (request.method === 'POST') {
      try {
        let raw = '';
        for await (const part of request) raw += part;
        const prompt = (JSON.parse(raw).input || [])
          .filter((row) => row.role === 'user')
          .flatMap((row) => row.content || [])
          .map((part) => part.text || '')
          .join('\n');
        const key = [...prompt.matchAll(/POPUP:([\w-]+)/g)].at(-1)?.[1];
        const round = rounds.get(key) || 0;
        rounds.set(key, round + 1);
        const output =
          round === 0
            ? scripts.get(key)
            : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'DONE-' + key }] }];
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          'data: ' +
            JSON.stringify({
              type: 'response.completed',
              response: { output, usage: { input_tokens: 5, output_tokens: 5 } },
            }) +
            '\n\n',
        );
      } catch (error) {
        failures.push(error.stack);
        response.writeHead(500);
        response.end();
      }
      return;
    }
    response.setHeader('content-type', 'text/html');
    response.end(
      `<html><head><title>Owned page ${request.url.slice(0, 12)} with a long title that must stay inside the popup</title></head><body><h1>Owned</h1></body></html>`,
    );
  });
  // A second owned endpoint stands for another Main server; it records connection attempts.
  const upgrades = [];
  peer.on('upgrade', (request, socket) => {
    upgrades.push(request.url);
    socket.destroy();
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  const origin = `http://127.0.0.1:${peer.address().port}`;
  const base = fixture.origin + '/popup-proof';
  const config = join(fixture.data, 'state/config.yaml');
  await writeFile(config, (await readFile(config, 'utf8')) + 'url: ' + base + '\n');
  await writeFile(
    fixture.modelPath,
    JSON.stringify({
      default: 'local',
      providers: { local: { providerType: 'openai-responses', baseUrl: origin, models: ['wire'] } },
    }),
  );
  return {
    fixture,
    origin,
    base,
    upgrades,
    scripts,
    rounds,
    failures,
    async close() {
      await fixture.cleanup();
      await new Promise((done) => peer.close(done));
    },
  };
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Downloads the runtime package from the owned Main and checks its browser-specific contents.
export async function downloadPackage(harness, browser, setup) {
  const firefox = browser === 'firefox';
  const response = await fetch(
    harness.base + (firefox ? '/node/browser-extension-firefox.zip' : '/node/browser-extension.zip'),
  );
  assert.equal(response.status, 200);
  const zip = Buffer.from(await response.arrayBuffer());
  assert(!zip.includes(Buffer.from(setup.pairingToken)), 'package must be credential-free');
  const zipPath = join(harness.fixture.root, browser + '.zip'),
    dir = join(harness.fixture.root, browser + '-extension');
  await writeFile(zipPath, zip);
  await mkdir(dir);
  const names = JSON.parse(
    execFileSync(
      'python3',
      ['-c', 'import zipfile,sys,json; z=zipfile.ZipFile(sys.argv[1]); z.extractall(sys.argv[2]); print(json.dumps(z.namelist()))', zipPath, dir],
      { encoding: 'utf8' },
    ),
  );
  assert(!names.some((name) => name.startsWith('test/')));
  assert(!names.includes('manifest.firefox.json'));
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  if (firefox) {
    assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, '153.0');
    assert(!manifest.background.service_worker);
    assert(!manifest.permissions.includes('debugger') && !manifest.permissions.includes('notifications'));
    assert(!names.includes('background/cdp.js') && !names.includes('background/cdpOps.js'));
    assert.equal(await readFile(join(dir, 'background/pageDriver.js'), 'utf8'), "export * from './firefox.js';\n");
  } else {
    assert(manifest.background.service_worker && manifest.permissions.includes('debugger'));
    assert(!names.includes('background/firefox.js') && names.includes('background/cdpOps.js'));
  }
  // The served icons are the current fox logo from this revision.
  const source = new URL('../../browser-node/', import.meta.url);
  for (const icon of ['icons/foxwarm.svg', 'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png'])
    assert.equal(sha(await readFile(join(dir, icon))), sha(await readFile(new URL(icon, source))), icon);
  assert.equal(
    sha(await readFile(join(dir, 'icons/foxwarm.svg'))),
    sha(await readFile(new URL('../public/favicon.svg', import.meta.url))),
  );
  for (const size of ['16', '32', '48', '128']) assert.equal(manifest.action.default_icon[size], `icons/icon${size}.png`);
  assert((await readFile(join(dir, 'popup/popup.html'), 'utf8')).includes('src="../icons/foxwarm.svg"'));
  return { zip, zipPath, dir, names };
}

// Runs in the popup document: no horizontal overflow and no element beyond the visible width.
function layout(document, window, forceAutoScrollbar) {
  const probe = document.createElement('style');
  if (forceAutoScrollbar) {
    probe.textContent = 'html { scrollbar-width: auto !important; }';
    document.head.append(probe);
  }
  const root = document.documentElement;
  void root.offsetWidth;
  const width = root.clientWidth;
  const offenders = [...document.body.querySelectorAll('*')]
    .filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && (rect.right > width + 0.5 || rect.left < -0.5);
    })
    .slice(0, 6)
    .map((element) => `${element.localName}#${element.id}.${element.className}`);
  const result = {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    clientWidth: width,
    scrollWidth: root.scrollWidth,
    clientHeight: root.clientHeight,
    scrollHeight: root.scrollHeight,
    scrollbarWidth: window.innerWidth - width,
    offenders,
  };
  probe.remove();
  return result;
}
function assertLayout(metrics, label) {
  assert(metrics.scrollWidth <= metrics.clientWidth, `${label}: horizontal overflow ${JSON.stringify(metrics)}`);
  assert.deepEqual(metrics.offenders, [], `${label}: clipped elements ${JSON.stringify(metrics)}`);
}
const fields = (document) =>
  ['#host-input', '#token-input', '#name-input'].map((selector) => document.querySelector(selector).value);
const editable = (document) =>
  ['#host-input', '#token-input', '#name-input'].map((selector) => !document.querySelector(selector).disabled);

/**
 * ui: { open(), close(), view(fn, ...args) in the popup as fn(document, window, ...args),
 * extension(fn, ...args) in an extension tab page, type(selector, text), clear(selector),
 * press(selector), screenshot(path) } using the engine's actual toolbar popup.
 */
export async function runPopupScenario(harness, ui, { engine, setup, nodeName, evidenceDir }) {
  const { fixture, base } = harness;
  const evidence = { steps: [], layout: {}, screenshots: [] };
  const msg = (message) => ui.extension((message) => chrome.runtime.sendMessage(message), message);
  const storage = () =>
    ui.extension(async () => ({
      local: await chrome.storage.local.get(null),
      session: await chrome.storage.session.get('connectionDraft'),
    }));
  const pending = async () => (await fixture.api('GET', '/api/nodes/onboarding/pending')).body.items;
  const shot = async (name) => {
    if (!evidenceDir) return;
    const file = join(evidenceDir, `${engine}-${name}.png`);
    await ui.screenshot(file);
    evidence.screenshots.push(file);
  };
  const reopen = async () => {
    await ui.close();
    await ui.open();
  };
  const step = (text) => evidence.steps.push(text);
  const firstTargetToken = 'synthetic-token-typed-for-first-target',
    forgetToken = 'synthetic-draft-before-forget';

  await ui.open();
  assert.deepEqual(await ui.view(fields), ['', '', '']);
  assert.deepEqual(await ui.view(editable), [true, true, true]);
  evidence.layout.empty = await ui.view(layout, false);
  assertLayout(evidence.layout.empty, 'empty popup');
  await shot('01-empty');

  // Literal workflow: the pairing token first, then the address, with the popup closed between.
  await ui.type('#token-input', setup.pairingToken);
  await reopen();
  assert.deepEqual(await ui.view(fields), ['', setup.pairingToken, '']);
  // The address is typed by hand across a popup closure; its valid prefix (http://1) does not
  // capture the token.
  await ui.type('#host-input', base.slice(0, 8));
  await reopen();
  assert.deepEqual(await ui.view(fields), [base.slice(0, 8), setup.pairingToken, '']);
  await ui.type('#host-input', base.slice(8));
  await ui.type('#name-input', nodeName);
  await reopen();
  assert.deepEqual(await ui.view(fields), [base, setup.pairingToken, nodeName]);
  let stored = await storage();
  const { host: draftHost, pairingToken: draftToken, nodeName: draftName } = stored.session.connectionDraft;
  assert.deepEqual([draftHost, draftToken, draftName], [base, setup.pairingToken, nodeName]);
  assert(!JSON.stringify(stored.local).includes(setup.pairingToken), 'draft token is session-only');
  assert.equal(stored.local.connection, undefined, 'typing does not save a connection');
  assert.equal((await msg({ type: 'get_state' })).state, 'disconnected');
  assert.deepEqual(await pending(), [], 'typing does not connect');
  await shot('02-draft-restored');
  step('token typed before address and name; each restored after the popup closed and reopened; no connect');

  // Intentional clears are part of the draft.
  await ui.clear('#name-input');
  await ui.clear('#host-input');
  await reopen();
  assert.deepEqual(await ui.view(fields), ['', setup.pairingToken, '']);
  step('cleared address and name stay cleared after reopen');

  // Invalid input reports an error and keeps every edit, including after reopen.
  await ui.type('#host-input', 'not a server address');
  await ui.type('#name-input', nodeName);
  await ui.press('#connect-btn');
  await until(async () => ui.view((document) => !document.querySelector('#action-error').hidden), 'invalid address error');
  assert.deepEqual(await ui.view(fields), ['not a server address', setup.pairingToken, nodeName]);
  evidence.layout.invalid = await ui.view(layout, false);
  assertLayout(evidence.layout.invalid, 'invalid address');
  await shot('03-invalid-address');
  await reopen();
  assert.deepEqual(await ui.view(fields), ['not a server address', setup.pairingToken, nodeName]);
  stored = await storage();
  assert(!JSON.stringify(stored.local).includes(setup.pairingToken));
  assert.deepEqual(await pending(), []);
  step('invalid address shows an error, keeps edits and the draft, and saves nothing');

  // Connect submits the visible fields and clears the draft.
  await ui.clear('#host-input');
  await ui.type('#host-input', base);
  await ui.press('#connect-btn');
  const approval = await until(
    async () => (await pending()).find((entry) => entry.requestedName === nodeName),
    'pairing request',
  );
  stored = await storage();
  assert.equal(stored.session.connectionDraft, undefined, 'connect clears the draft');
  assert.equal(await ui.view((document) => document.querySelector('#token-input').value), '');
  await until(async () => ui.view((document) => !!document.querySelector('#pairing-info:not([style*="none"])')), 'pending card');
  evidence.layout.pending = await ui.view(layout, false);
  assertLayout(evidence.layout.pending, 'pending approval');
  await shot('04-pending-approval');
  await fixture.api('POST', '/api/nodes/onboarding/approve', { pendingId: approval.id });
  await until(async () => (await msg({ type: 'get_state' })).state === 'registered', 'registered');
  await reopen();
  assert.deepEqual(await ui.view(fields), [base, '', nodeName]);
  assert.deepEqual(await ui.view(editable), [false, false, false]);
  step('Connect paired with the token typed first; draft cleared; reopened popup shows the stored target');

  // Long sharing and confirmation content.
  await ui.close();
  const windowId = await ui.extension(async () => (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id);
  const tabs = [];
  for (let index = 0; index < 4; index++)
    tabs.push(
      await ui.extension(
        (url, windowId) => chrome.tabs.create({ url, windowId, active: false }),
        `${harness.origin}/${index}/${LONG}?query=${LONG}`,
        windowId,
      ),
    );
  await until(async () => {
    for (const tab of tabs)
      if ((await ui.extension((id) => chrome.tabs.get(id), tab.id)).status !== 'complete') return false;
    return true;
  }, 'long tabs');
  for (const domain of ['example.test', 'a-very-long-subdomain-for-layout.example-of-a-long-hostname.test'])
    await msg({ type: 'set_domain_permission', domain, level: 'ask' });
  await msg({ type: 'set_window_permission', windowId, level: 'ask' });
  await msg({ type: 'set_tab_permission', tabId: tabs[1].id, level: 'auto' });
  const sessionId = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'popup-' + engine })).body.sessionId;
  harness.scripts.set('ask', [
    functionCall('ask', 'call_tool', {
      toolId: `node:${nodeName}/browser_navigate`,
      args: { tabId: tabs[0].id, url: `${harness.origin}/navigated/${LONG}${LONG}` },
    }),
  ]);
  assert.equal(
    (await fixture.api('POST', '/api/sessions/' + encodeURIComponent(sessionId) + '/message', { text: 'POPUP:ask' })).status,
    202,
  );
  await until(async () => (await msg({ type: 'get_pending_confirmations' })).confirmations.length === 1, 'Ask request');
  await ui.open();
  await until(async () => ui.view((document) => !!document.querySelector('.confirmation-item [data-approved="false"]')), 'confirmation card');
  await until(async () => ui.view((document) => document.querySelectorAll('.tab-item').length >= 4), 'tab rows');
  evidence.layout.content = await ui.view(layout, false);
  assertLayout(evidence.layout.content, 'long sharing and confirmation content');
  assert(evidence.layout.content.scrollHeight > evidence.layout.content.clientHeight, 'content scrolls vertically');
  evidence.layout.contentAutoScrollbar = await ui.view(layout, true);
  assertLayout(evidence.layout.contentAutoScrollbar, 'full-width classic scrollbar');
  await ui.view((document) => document.querySelector('#permissions-panel .subsection').scrollIntoView());
  await shot('05-online-sharing');
  await ui.view((document, window) => window.scrollTo(0, document.documentElement.scrollHeight));
  const actions = await ui.view((document) => {
    const rect = document.querySelector('.confirmation-item [data-approved="false"]').getBoundingClientRect();
    return { right: rect.right, bottom: rect.bottom, width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
  });
  assert(actions.right <= actions.width && actions.bottom <= actions.height, JSON.stringify(actions));
  await shot('06-confirmation-scrolled');
  await ui.press('.confirmation-item [data-approved="false"]');
  await until(async () => {
    if (harness.failures.length) throw new Error(harness.failures.join('\n'));
    const state = JSON.parse(await readFile(join(fixture.data, 'state/sessions', sessionId + '.json'), 'utf8'));
    return state.history.some((row) => row.parts?.some((part) => part.text === 'DONE-ask'));
  }, 'denied model turn', 30000);
  step('long tabs, site rules, explicit window/tab rules and an Ask card fit without horizontal overflow; Deny reachable by vertical scroll');

  // A token typed for one server never follows an address replaced in the popup.
  await ui.press('#disconnect-btn');
  await until(async () => (await ui.view(editable)).every(Boolean), 'editable after Stop');
  await ui.type('#token-input', firstTargetToken);
  await ui.type('#host-input', '/');
  await reopen();
  assert.deepEqual(await ui.view(fields), [base + '/', firstTargetToken, nodeName], 'equivalent address keeps the token');
  const other = harness.origin + '/other-main';
  await ui.clear('#host-input');
  assert.equal((await ui.view(fields))[1], firstTargetToken, 'an empty address is not a new target');
  await ui.type('#host-input', other);
  const replaced = await ui.view(fields);
  await reopen();
  const reopened = await ui.view(fields);
  await shot('07-changed-target');
  await ui.press('#connect-btn');
  await new Promise((done) => setTimeout(done, 1500));
  // Observed at the other server first: it must receive no connection, least of all the token.
  assert.deepEqual(harness.upgrades, [], 'the other server receives no connection');
  assert.deepEqual(replaced, [other, '', nodeName]);
  assert.deepEqual(reopened, [other, '', nodeName]);
  assert(await ui.view((document) => !document.querySelector('#action-error').hidden), 'token required for the new server');
  stored = await storage();
  assert(!JSON.stringify(stored).includes(firstTargetToken));
  step('token typed for the first server kept for an equivalent address, cleared when the address became another server; Connect sent nothing there');

  // Pairing to a server other than the remembered one takes an explicitly entered token.
  await ui.clear('#host-input');
  await ui.type('#host-input', base);
  await ui.type('#token-input', setup.pairingToken);
  await ui.press('#connect-btn');
  const repair = await until(
    async () => (await pending()).find((entry) => entry.requestedName === nodeName),
    'second pairing request',
  );
  await fixture.api('POST', '/api/nodes/onboarding/approve', { pendingId: repair.id });
  await until(async () => (await msg({ type: 'get_state' })).state === 'registered', 'registered again');
  assert.deepEqual(harness.upgrades, []);
  await ui.press('#disconnect-btn');
  await until(async () => (await ui.view(editable)).every(Boolean), 'editable after second Stop');
  step('remembered address replaced by hand, token entered again, paired again');

  // Forget clears a typed token while keeping unsubmitted address edits.
  await ui.clear('#host-input');
  await ui.type('#host-input', base);
  await ui.type('#token-input', forgetToken);
  await ui.press('#reset-btn');
  await until(async () => (await ui.view(fields))[1] === '', 'token cleared by Forget');
  await reopen();
  assert.deepEqual(await ui.view(fields), [base, '', nodeName]);
  stored = await storage();
  assert.equal(stored.session.connectionDraft.pairingToken, '');
  for (const secret of [forgetToken, firstTargetToken, setup.pairingToken])
    assert(!JSON.stringify(stored.local).includes(secret));
  step('Forget clears the typed token and keeps the typed address across reopen');
  await ui.close();
  return evidence;
}
