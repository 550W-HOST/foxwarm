// Shared real toolbar-popup scenario for the served Chrome and Firefox Browser Node packages:
// unsubmitted connection fields across popup close/reopen, pairing, the current tab and window
// across two windows with changing precedence, Ask, collapsed sections, rejection, Forget, target
// changes and overflow-free layout with long content. Each engine's e2e entry supplies a driver
// for its actual popup; Main, profiles and ports are owned.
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
// Friendly sample sites for screenshots. Browsers reach them through the owned peer server
// configured as their HTTP proxy, so the URLs carry real hostnames without DNS or ports.
// They use the reserved .test domain: Chrome for Testing refuses example.com/.org/.net
// navigations with ERR_BLOCKED_BY_CLIENT.
export const SITES = {
  docs: ['docs.example.test', '/q3-planning', 'Q3 planning notes · Docs'],
  calendar: ['calendar.example.test', '/week', 'Team calendar · This week'],
  mail: ['mail.example.test', '/inbox', 'Inbox (3) · Mail'],
  news: ['news.example.test', '/today', 'Morning briefing: "What to watch" · News'],
  compose: ['mail.example.test', '/compose', 'New message · Mail'],
};
const siteUrl = (key) => `http://${SITES[key][0]}${SITES[key][1]}`;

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
    if (/^http:\/\//.test(request.url)) {
      const url = new URL(request.url);
      const site = Object.values(SITES).find(([host, path]) => host === url.host && path === url.pathname);
      response.end(`<html><head><meta charset="utf-8"><title>${site?.[2] || url.host}</title></head><body><h1>${site?.[2] || url.host}</h1></body></html>`);
      return;
    }
    response.end(
      `<html><head><title>Owned page ${request.url.slice(0, 12)} with a long title that must stay inside the popup</title></head><body><h1>Owned</h1></body></html>`,
    );
  });
  // Browsers may try HTTPS first; refuse tunnels so they settle on the sample HTTP pages.
  peer.on('connect', (request, socket) => socket.destroy());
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
    proxyPort: peer.address().port,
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
  assert(!names.includes('package.json'));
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
const visible = (document, window, selector) => {
  const element = document.querySelector(selector);
  return !!element && element.checkVisibility();
};
// The first screen: what the popup says about the tab and window it was opened from.
const current = (document) => {
  const pressed = (selector) => document.querySelector(`${selector} [aria-pressed="true"]`)?.dataset.level || null;
  const id = (selector) => Number(document.querySelector(`${selector} [data-kind]`)?.dataset.id) || null;
  const bottom = Math.max(
    ...['#current-tab-control', '#current-window-control'].map((selector) => document.querySelector(selector).getBoundingClientRect().bottom),
  );
  return {
    tabId: id('#current-tab-control'),
    title: document.querySelector('#current-tab-page .page-title')?.textContent || '',
    host: document.querySelector('#current-tab-page .page-host')?.textContent || '',
    tab: pressed('#current-tab-control'),
    tabDisabled: [...document.querySelectorAll('#current-tab-control .seg')].every((button) => button.disabled),
    source: document.querySelector('#current-tab-source').textContent,
    reset: document.querySelector('#current-tab-control .reset')?.textContent || null,
    windowId: id('#current-window-control'),
    window: pressed('#current-window-control'),
    windowSummary: document.querySelector('#current-window-summary').textContent,
    aboveFold: document.documentElement.scrollTop === 0 && bottom <= document.documentElement.clientHeight,
  };
};
const openAll = (document) => document.querySelectorAll('details').forEach((details) => (details.open = true));

/**
 * ui: { open(windowId?), close(), view(fn, ...args) in the popup as fn(document, window, ...args),
 * extension(fn, ...args) in an extension tab page, type(selector, text), clear(selector),
 * press(selector), screenshot(path) } using the engine's actual toolbar popup. open() without a
 * window opens it in the window of the extension tab page.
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
  const resolve = async (tabId) => (await msg({ type: 'resolve_permission', tabId })).level;
  const shot = async (name) => {
    if (!evidenceDir) return;
    const file = join(evidenceDir, `${engine}-${name}.png`);
    // Screenshots show the popup as a pointer user sees it, without the keyboard focus ring.
    await ui.view((document) => document.activeElement?.blur());
    await ui.screenshot(file);
    evidence.screenshots.push(file);
  };
  const reopen = async () => {
    await ui.close();
    await ui.open();
  };
  const step = (text) => evidence.steps.push(text);
  const measure = async (label, force = false) => {
    const metrics = await ui.view(layout, force);
    assertLayout(metrics, label);
    return metrics;
  };
  const firstTargetToken = 'synthetic-token-typed-for-first-target',
    forgetToken = 'synthetic-draft-before-forget';
  const modelTurn = async (sessionId, key, calls) => {
    harness.scripts.set(key, calls);
    const sent = await fixture.api('POST', '/api/sessions/' + encodeURIComponent(sessionId) + '/message', { text: 'POPUP:' + key });
    assert.equal(sent.status, 202);
  };
  const turnDone = (sessionId, key) =>
    until(async () => {
      if (harness.failures.length) throw new Error(harness.failures.join('\n'));
      const state = JSON.parse(await readFile(join(fixture.data, 'state/sessions', sessionId + '.json'), 'utf8'));
      return state.history.some((row) => row.parts?.some((part) => part.text === 'DONE-' + key));
    }, 'model turn ' + key, 30000);

  await ui.open();
  assert.deepEqual(await ui.view(fields), ['', '', '']);
  assert.deepEqual(await ui.view(editable), [true, true, true]);
  assert(!(await ui.view(visible, '#sharing')), 'an unpaired popup shows pairing, with sharing collapsed');
  assert(await ui.view(visible, '#sharing-unpaired'));
  evidence.layout.unpaired = await measure('unpaired popup');
  await shot('01-unpaired');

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
  await until(async () => ui.view(visible, '#action-error'), 'invalid address error');
  assert.deepEqual(await ui.view(fields), ['not a server address', setup.pairingToken, nodeName]);
  evidence.layout.invalid = await measure('invalid address');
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
  await until(async () => ui.view(visible, '#pairing-info'), 'pending card');
  assert.equal(await ui.view((document) => document.querySelector('#approval-command').textContent), approval.id);
  assert(await ui.view(visible, '#disconnect-btn'), 'Stop while awaiting approval');
  evidence.layout.pending = await measure('pending approval');
  await shot('02-pending-approval');
  await fixture.api('POST', '/api/nodes/onboarding/approve', { pendingId: approval.id });
  await until(async () => (await msg({ type: 'get_state' })).state === 'registered', 'registered');
  await until(async () => ui.view(visible, '#sharing'), 'sharing after approval in the open popup');
  await reopen();
  assert.deepEqual(await ui.view(editable), [false, false, false]);
  assert(!(await ui.view(visible, '#connection-form')), 'online popup hides the connection form');
  assert.deepEqual(
    await ui.view((document) => [document.querySelector('#node-name-display').textContent, document.querySelector('#host-display').textContent]),
    [nodeName, base],
  );
  step('Connect paired with the token typed first; draft cleared; online popup shows the Node and Stop instead of the form');

  // The tab and window this popup belongs to, across several windows and changing precedence.
  const home = await ui.extension(async () => (await chrome.windows.getCurrent()).id);
  const create = (key, windowId, active) =>
    ui.extension((url, windowId, active) => chrome.tabs.create({ url, windowId, active }), siteUrl(key), windowId, active);
  const loaded = async (pages) => {
    let last;
    try {
      await until(async () => {
        for (const [tab, key] of pages) {
          last = await ui.extension((id) => chrome.tabs.get(id), tab.id);
          if (last.status !== 'complete' || last.title !== SITES[key][2]) return false;
        }
        return true;
      }, 'sample pages');
    } catch (error) {
      throw new Error(`${error.message}: ${JSON.stringify({ url: last?.url, title: last?.title, status: last?.status })}`);
    }
  };
  await ui.close();
  const calendar = await create('calendar', home, false);
  const docs = await create('docs', home, true);
  const other = await ui.extension((url) => chrome.windows.create({ url, focused: false }), siteUrl('mail'));
  const mail = (await ui.extension((id) => chrome.tabs.query({ windowId: id }), other.id))[0];
  const news = await create('news', other.id, false);
  await loaded([[calendar, 'calendar'], [docs, 'docs'], [mail, 'mail'], [news, 'news']]);
  await ui.open(home);
  let view = await ui.view(current);
  assert.equal(view.tabId, docs.id, 'current tab is the active tab of the popup window');
  assert.equal(view.windowId, home);
  assert.deepEqual([view.title, view.host, view.tab, view.source, view.window], [SITES.docs[2], SITES.docs[0], 'off', 'Off by default', 'off']);
  assert(view.aboveFold, 'current tab and window controls are visible without scrolling');
  await ui.press('#current-window-control [data-level="auto"]');
  view = await until(async () => ((view = await ui.view(current)).window === 'auto' && view.tab === 'auto' ? view : null), 'window Auto');
  assert.equal(view.source, 'From this window');
  assert.deepEqual([await resolve(docs.id), await resolve(calendar.id), await resolve(mail.id)], ['auto', 'auto', 'off']);
  await ui.press('#current-tab-control [data-level="ask"]');
  view = await until(async () => ((view = await ui.view(current)).tab === 'ask' ? view : null), 'tab Ask');
  assert.deepEqual([view.source, view.reset, view.window], ['Set for this tab', 'Use window setting · Auto', 'auto']);
  assert.deepEqual([await resolve(docs.id), await resolve(calendar.id)], ['ask', 'auto']);
  evidence.layout.online = await measure('online first screen');
  evidence.layout.onlineAutoScrollbar = await measure('online first screen, full-width scrollbar', true);
  await shot('03-online');
  // A site rule sits between the tab and the window.
  await ui.view((document) => (document.querySelector('#site-rules').open = true));
  await ui.type('#new-domain-input', SITES.docs[0]);
  await ui.view((document) => (document.querySelector('#new-domain-level').value = 'off'));
  await ui.press('#add-domain-btn');
  await until(async () => ui.view((document) => document.querySelectorAll('#domain-rules-list .rule-item').length === 1), 'site rule');
  assert.equal((await ui.view(current)).tab, 'ask', 'a tab setting overrides the site rule');
  assert.equal((await ui.view(current)).reset, 'Use site rule · Off');
  await ui.press('#current-tab-control .reset');
  view = await until(async () => ((view = await ui.view(current)).source.startsWith('Site rule') ? view : null), 'tab reset to site rule');
  assert.deepEqual([view.tab, view.source, view.reset], ['off', `Site rule · ${SITES.docs[0]}`, null]);
  assert.equal(await resolve(docs.id), 'off');
  await ui.press('#domain-rules-list .reset');
  view = await until(async () => ((view = await ui.view(current)).source === 'From this window' ? view : null), 'site rule removed');
  assert.equal(view.tab, 'auto');
  assert.equal(await resolve(docs.id), 'auto');
  step('popup window active tab and window identified; window Auto, tab Ask overriding it, a site rule under the tab, Reset to the site rule, and removing the site rule back to the window, each confirmed by the background resolver');

  // While the popup stays open the tab moves to another site: the card follows promptly, a
  // grant drawn for the old site is refused, and the old site's inactive tab rule can be cleared.
  await ui.press('#current-tab-control [data-level="ask"]');
  await until(async () => (await ui.view(current)).tab === 'ask', 'tab Ask on the first site');
  await ui.extension((id, url) => chrome.tabs.update(id, { url }), docs.id, siteUrl('news'));
  view = await until(async () => ((view = await ui.view(current)).title === SITES.news[2] ? view : null), 'card follows navigation', 5000);
  assert.deepEqual([view.tab, view.source, view.reset], ['auto', 'From this window', `Clear Ask rule for ${SITES.docs[0]}`]);
  await ui.view((document) => (document.querySelector('#current-tab-control [data-kind]').dataset.origin = 'http://docs.example.test'));
  await ui.press('#current-tab-control [data-level="auto"]');
  await until(async () => ui.view(visible, '#action-error'), 'stale grant refused');
  assert.equal(await resolve(docs.id), 'auto');
  assert.equal((await ui.view(current)).reset, `Clear Ask rule for ${SITES.docs[0]}`, 'refused grant wrote nothing');
  await ui.press('#current-tab-control .reset');
  await until(async () => (await ui.view(current)).reset === null, 'inactive rule cleared');
  await ui.extension((id, url) => chrome.tabs.update(id, { url }), docs.id, siteUrl('docs'));
  view = await until(async () => ((view = await ui.view(current)).title === SITES.docs[2] ? view : null), 'card back on the first site', 5000);
  assert.deepEqual([view.tab, view.source], ['auto', 'From this window'], 'back on the first site the tab follows the window');
  step('open popup followed navigation; a grant drawn for the previous site was refused; the previous site\'s inactive tab rule was named and cleared, so returning there follows the window');

  // The other window: its own active tab and window, not the first or every active tab.
  await ui.close();
  await ui.open(other.id);
  view = await ui.view(current);
  assert.deepEqual([view.tabId, view.windowId, view.title, view.tab, view.window], [mail.id, other.id, SITES.mail[2], 'off', 'off']);
  await ui.press('#current-window-control [data-level="ask"]');
  await until(async () => (await ui.view(current)).window === 'ask', 'other window Ask');
  assert.deepEqual([await resolve(mail.id), await resolve(news.id), await resolve(docs.id)], ['ask', 'ask', 'auto']);
  // An unsupported current page keeps the window control.
  await ui.close();
  const blank = await ui.extension((windowId) => chrome.tabs.create({ url: 'about:blank', windowId, active: true }), other.id);
  await ui.open(other.id);
  view = await ui.view(current);
  assert.equal(view.tabId, blank.id);
  assert(view.tabDisabled && view.tab === null, 'unsupported tab cannot be switched');
  assert.equal(view.source, 'Can’t be shared');
  await ui.press('#current-window-control [data-level="auto"]');
  await until(async () => (await ui.view(current)).window === 'auto', 'window Auto from an unsupported tab');
  assert.equal(await resolve(news.id), 'auto');
  await ui.press('#current-window-control [data-level="ask"]');
  await until(async () => (await ui.view(current)).window === 'ask', 'window back to Ask');
  await ui.close();
  await ui.extension((id) => chrome.tabs.remove(id), blank.id);
  step('second window: its active tab and window shown and switched; first window unaffected; unsupported active page disables the tab control and keeps the window control');

  // An Ask request is first on screen with its full context and is answered in one click.
  const sessionId = (await fixture.api('POST', '/api/sessions', { agentId: 'main', sessionId: 'weekly-review' })).body.sessionId;
  await modelTurn(sessionId, 'compose', [
    functionCall('compose', 'call_tool', { toolId: `node:${nodeName}/browser_navigate`, args: { tabId: mail.id, url: siteUrl('compose') } }),
  ]);
  await until(async () => (await msg({ type: 'get_pending_confirmations' })).confirmations.length === 1, 'Ask request');
  await msg({ type: 'set_domain_permission', domain: 'bank.example.test', level: 'off' });
  await msg({ type: 'set_domain_permission', domain: SITES.calendar[0], level: 'auto' });
  await ui.open(home);
  await until(async () => ui.view(visible, '.confirmation-item [data-approved="true"]'), 'approval card');
  const card = await ui.view((document) => {
    const item = document.querySelector('.confirmation-item');
    const allow = item.querySelector('[data-approved="true"]').getBoundingClientRect();
    return { text: item.textContent, allowBottom: allow.bottom, height: document.documentElement.clientHeight };
  });
  assert(card.allowBottom <= card.height, 'Allow is visible without scrolling');
  for (const text of ['browser_navigate', sessionId, SITES.mail[2], siteUrl('mail'), siteUrl('compose')])
    assert(card.text.includes(text), 'approval shows ' + text);
  evidence.layout.ask = await measure('Ask request');
  await shot('04-ask');
  await ui.press('.confirmation-item [data-approved="true"]');
  await turnDone(sessionId, 'compose');
  await loaded([[mail, 'compose']]);
  assert(!(await ui.view(visible, '#confirmations-panel')), 'answered request leaves the popup');
  // browser_open names its destination with the window list's label.
  await modelTurn(sessionId, 'open', [
    functionCall('open', 'call_tool', { toolId: `node:${nodeName}/browser_open`, args: { windowId: other.id, url: siteUrl('news') } }),
  ]);
  await until(async () => ui.view(visible, '.confirmation-item [data-approved="false"]'), 'open request');
  const destination = await ui.view((document, window, id) => ({
    where: document.querySelector('.confirmation-item .approval-window').textContent,
    listed: document.querySelector(`#tabs-list [data-kind="window"][data-id="${id}"]`).closest('.window-header').querySelector('h3').textContent,
  }), other.id);
  assert.equal(destination.where, `New tab in ${destination.listed}`);
  assert.notEqual(destination.listed, 'This window');
  await ui.press('.confirmation-item [data-approved="false"]');
  await turnDone(sessionId, 'open');
  step('Ask request for the other window shown first with tool, Agent, Session, page and arguments; Allow above the fold navigated the tab; a browser_open request named its window with the list label');

  // Secondary UI: every window and tab, site rules and help, without clipped controls.
  await ui.view(openAll);
  await until(async () => ui.view((document) => document.querySelectorAll('.window-group').length >= 2), 'window groups');
  const lists = await ui.view((document) => ({
    windows: [...document.querySelectorAll('.window-group h3')].map((heading) => heading.textContent),
    here: document.querySelector('.tab-item .here')?.closest('.tab-item').dataset.tabId,
    sites: [...document.querySelectorAll('.rule-domain')].map((element) => element.textContent),
  }));
  assert(lists.windows.length >= 2 && lists.windows.includes('This window'), JSON.stringify(lists.windows));
  assert.equal(Number(lists.here), docs.id);
  assert.deepEqual(lists.sites.sort(), ['bank.example.test', SITES.calendar[0]].sort());
  evidence.layout.secondary = await measure('secondary sections');
  evidence.layout.secondaryAutoScrollbar = await measure('secondary sections, full-width scrollbar', true);
  await ui.view((document) => document.querySelector('#all-tabs').scrollIntoView());
  await shot('05-windows-and-tabs');
  await ui.view((document) => document.querySelector('#site-rules').scrollIntoView());
  await shot('06-site-rules-and-help');
  // A quoted page title stays intact in the row text and the control's accessible label.
  const quoted = await ui.view(
    (document, window, id) => {
      const row = document.querySelector(`.tab-item[data-tab-id="${id}"]`);
      const group = row.querySelector('[role="group"]');
      return { title: row.querySelector('.tab-title').textContent, label: group.getAttribute('aria-label'), buttons: group.querySelectorAll('button').length };
    },
    news.id,
  );
  assert.deepEqual(quoted, { title: SITES.news[2], label: `Sharing for ${SITES.news[2]}`, buttons: 3 });
  await ui.press(`.tab-item[data-tab-id="${news.id}"] [data-level="off"]`);
  await until(async () => (await resolve(news.id)) === 'off', 'other window tab Off from the list');
  await until(async () => ui.view(visible, `.tab-item[data-tab-id="${news.id}"] .reset`), 'Reset on the changed row');
  await ui.press(`.tab-item[data-tab-id="${news.id}"] .reset`);
  await until(async () => (await resolve(news.id)) === 'ask', 'other window tab reset from the list');
  step('secondary sections list both windows with this tab marked, site rules and help; a tab in the other window set Off and reset from the list');

  // Long titles, URLs, rules and an Ask card fit without horizontal overflow.
  await ui.close();
  const tabs = [];
  for (let index = 0; index < 4; index++)
    tabs.push(
      await ui.extension(
        (url, windowId) => chrome.tabs.create({ url, windowId, active: false }),
        `${harness.origin}/${index}/${LONG}?query=${LONG}`,
        home,
      ),
    );
  await until(async () => {
    for (const tab of tabs)
      if ((await ui.extension((id) => chrome.tabs.get(id), tab.id)).status !== 'complete') return false;
    return true;
  }, 'long tabs');
  await msg({ type: 'set_domain_permission', domain: 'a-very-long-subdomain-for-layout.example-of-a-long-hostname.test', level: 'ask' });
  await msg({ type: 'set_window_permission', windowId: home, level: 'ask' });
  await msg({ type: 'set_tab_permission', tabId: tabs[1].id, level: 'auto' });
  await modelTurn(sessionId, 'long', [
    functionCall('long', 'call_tool', {
      toolId: `node:${nodeName}/browser_navigate`,
      args: { tabId: tabs[0].id, url: `${harness.origin}/navigated/${LONG.repeat(6)}` },
    }),
  ]);
  await until(async () => (await msg({ type: 'get_pending_confirmations' })).confirmations.length === 1, 'long Ask request');
  await ui.open(home);
  await until(async () => ui.view(visible, '.confirmation-item [data-approved="false"]'), 'long confirmation card');
  // The full arguments scroll in their own area; Allow, Deny and Stop stay on the first screen.
  const reach = await ui.view((document) => {
    const bottom = (selector) => document.querySelector(selector).getBoundingClientRect().bottom;
    const args = document.querySelector('.confirmation-args');
    return {
      scrolls: args.scrollHeight > args.clientHeight,
      bottoms: ['.confirmation-item [data-approved="true"]', '.confirmation-item [data-approved="false"]', '#disconnect-btn'].map(bottom),
      height: document.documentElement.clientHeight,
    };
  });
  assert(reach.scrolls, 'long arguments scroll inside the card');
  assert(reach.bottoms.every((bottom) => bottom <= reach.height), JSON.stringify(reach));
  await ui.view(openAll);
  await until(async () => ui.view((document) => document.querySelectorAll('.tab-item').length >= 8), 'tab rows');
  evidence.layout.content = await measure('long sharing and confirmation content');
  assert(evidence.layout.content.scrollHeight > evidence.layout.content.clientHeight, 'content scrolls vertically');
  evidence.layout.contentAutoScrollbar = await measure('long content, full-width scrollbar', true);
  await ui.press('.confirmation-item [data-approved="false"]');
  await turnDone(sessionId, 'long');
  // The remaining steps don't need the long tabs; fewer open sites keep the browsers light.
  await ui.extension((ids) => chrome.tabs.remove(ids), tabs.map((tab) => tab.id));
  step('long tabs, site rules, explicit rules and a long Ask card fit without horizontal overflow, also with a full-width scrollbar; Deny answered the request');

  // A token typed for one server never follows an address replaced in the popup.
  await ui.press('#disconnect-btn');
  await until(async () => (await ui.view(editable)).every(Boolean), 'editable after Stop');
  assert(await ui.view(visible, '#sharing'), 'a stopped, paired popup keeps the sharing controls');
  await ui.type('#token-input', firstTargetToken);
  await ui.type('#host-input', '/');
  await reopen();
  assert.deepEqual(await ui.view(fields), [base + '/', firstTargetToken, nodeName], 'equivalent address keeps the token');
  const otherMain = harness.origin + '/other-main';
  await ui.clear('#host-input');
  assert.equal((await ui.view(fields))[1], firstTargetToken, 'an empty address is not a new target');
  await ui.type('#host-input', otherMain);
  const replaced = await ui.view(fields);
  await reopen();
  const reopened = await ui.view(fields);
  await ui.press('#connect-btn');
  await new Promise((done) => setTimeout(done, 1500));
  // Observed at the other server first: it must receive no connection, least of all the token.
  assert.deepEqual(harness.upgrades, [], 'the other server receives no connection');
  assert.deepEqual(replaced, [otherMain, '', nodeName]);
  assert.deepEqual(reopened, [otherMain, '', nodeName]);
  assert(await ui.view(visible, '#action-error'), 'token required for the new server');
  stored = await storage();
  assert(!JSON.stringify(stored).includes(firstTargetToken));
  step('token typed for the first server kept for an equivalent address, cleared when the address became another server; Connect sent nothing there');

  // Pairing to a server other than the remembered one takes an explicitly entered token; a
  // rejected request returns to the form with a reason.
  await ui.clear('#host-input');
  await ui.type('#host-input', base);
  await ui.type('#token-input', setup.pairingToken);
  await ui.press('#connect-btn');
  const refused = await until(
    async () => (await pending()).find((entry) => entry.requestedName === nodeName),
    'pairing request to reject',
  );
  await fixture.api('POST', '/api/nodes/onboarding/reject', { pendingId: refused.id });
  await until(async () => ui.view(visible, '#connection-notice'), 'rejection notice');
  assert.equal((await msg({ type: 'get_state' })).state, 'pair_rejected');
  assert.deepEqual(await ui.view(editable), [true, true, true]);
  assert.match(await ui.view((document) => document.querySelector('#connection-notice').textContent), /rejected/);
  evidence.layout.rejected = await measure('rejected pairing');
  await shot('07-rejected');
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
  step('remembered address replaced by hand with an explicit token; a rejected request shows the reason and keeps the form; the next request paired');

  // Forget clears a typed token while keeping unsubmitted address edits.
  await ui.clear('#host-input');
  await ui.type('#host-input', base);
  await ui.type('#token-input', forgetToken);
  await ui.press('#reset-btn');
  await until(async () => (await ui.view(fields))[1] === '', 'token cleared by Forget');
  await reopen();
  assert.deepEqual(await ui.view(fields), [base, '', nodeName]);
  // Grants outlive Forget; they stay revocable before pairing again.
  assert(!(await ui.view(visible, '#sharing')), 'Forget returns to the pairing screen');
  await ui.view((document) => (document.querySelector('#sharing-unpaired').open = true));
  assert.equal((await ui.view(current)).window, 'ask');
  await ui.press('#current-window-control [data-level="off"]');
  await until(async () => (await ui.view(current)).window === 'off', 'window revoked before pairing');
  evidence.layout.unpairedSharing = await measure('sharing before pairing');
  await shot('08-sharing-before-pairing');
  assert.equal(await resolve(docs.id), 'off');
  stored = await storage();
  assert.equal(stored.session.connectionDraft.pairingToken, '');
  for (const secret of [forgetToken, firstTargetToken, setup.pairingToken])
    assert(!JSON.stringify(stored.local).includes(secret));
  step('Forget clears the typed token, keeps the typed address across reopen and returns to pairing; the collapsed Sharing section revoked the remaining window grant');
  await ui.close();
  return evidence;
}
