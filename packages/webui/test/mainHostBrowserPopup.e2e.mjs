// The actual Chrome/Chromium toolbar popup of the served package: unsubmitted connection
// fields across close/reopen, pairing, clearing, Forget, target changes and layout. Ordinary
// entry is headless; --owned-xvfb runs headed (classic scrollbars) on an owned Xvfb display.
// FOXWARM_POPUP_EVIDENCE_DIR optionally receives screenshots and metrics.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { until } from './mainHostFixture.mjs';
import { createPopupHarness, downloadPackage, runPopupScenario } from './browserPopupScenario.mjs';

const ownedXvfb = process.argv.slice(2).includes('--owned-xvfb');
assert(!ownedXvfb || process.env.DISPLAY, '--owned-xvfb requires an explicitly owned Xvfb display.');
const evidenceDir = process.env.FOXWARM_POPUP_EVIDENCE_DIR;
if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
const harness = await createPopupHarness('chrome-popup');
let browser, stage = 'Main startup';
try {
  await harness.fixture.start();
  stage = 'served package';
  const setup = (await harness.fixture.api('POST', '/api/nodes/onboarding/browser', { fallbackUrl: harness.fixture.origin })).body;
  assert.equal(setup.baseUrl, harness.base);
  const pkg = await downloadPackage(harness, 'chrome', setup);
  stage = 'browser launch';
  browser = await puppeteer.launch({
    executablePath: process.env.FOXWARM_CHROMIUM || '/usr/bin/chromium',
    headless: !ownedXvfb,
    pipe: true,
    enableExtensions: true,
    userDataDir: join(harness.fixture.root, 'profile'),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1280,900'],
  });
  await browser.installExtension(pkg.dir);
  const workerTarget = await browser.waitForTarget(
    (target) => target.type() === 'service_worker' && target.url().endsWith('/background/main.js'),
  );
  const worker = await workerTarget.worker();
  const popupUrl = 'chrome-extension://' + new URL(workerTarget.url()).host + '/popup/popup.html';
  // A separate extension tab page carries background messages and tab/storage reads.
  const extensionPage = (await browser.pages())[0] || (await browser.newPage());
  await extensionPage.goto(popupUrl);
  let popup;
  const view = (fn, ...args) => popup.evaluate(`(${fn})(document, window, ...${JSON.stringify(args)})`);
  const ui = {
    async open() {
      assert(!popup, 'popup already open');
      const opened = browser.waitForTarget(
        (target) => target.type() === 'page' && target.url() === popupUrl && target !== extensionPage.target(),
        { timeout: 10000 },
      );
      await worker.evaluate('chrome.action.openPopup()');
      popup = await (await opened).asPage();
      await until(async () => view((document) =>
        document.readyState === 'complete' && document.querySelector('#status-badge').textContent !== 'Disconnected' && !!document.querySelector('.window-group'),
      ).catch(() => false), 'popup loaded');
    },
    async close() {
      await popup.close();
      popup = undefined;
    },
    view,
    extension: (fn, ...args) => extensionPage.evaluate(fn, ...args),
    async type(selector, text) {
      await popup.focus(selector);
      await popup.$eval(selector, (input) => input.setSelectionRange(input.value.length, input.value.length));
      await popup.keyboard.type(text);
    },
    async clear(selector) {
      await popup.focus(selector);
      await popup.$eval(selector, (input) => input.select());
      await popup.keyboard.press('Backspace');
    },
    async press(selector) {
      await popup.click(selector);
    },
    async screenshot(file) {
      await popup.screenshot({ path: file, captureBeyondViewport: false });
    },
  };
  stage = 'popup scenario';
  const evidence = await runPopupScenario(harness, ui, { engine: 'chrome', setup, nodeName: 'popup-chrome', evidenceDir });
  evidence.browser = await browser.version();
  evidence.mode = ownedXvfb ? 'owned-xvfb' : 'headless';
  console.log(JSON.stringify({ browser: evidence.browser, mode: evidence.mode, steps: evidence.steps, layout: evidence.layout }, null, 2));
  if (evidenceDir) await writeFile(join(evidenceDir, 'chrome-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
} catch (error) {
  console.error('Chrome popup stage: ' + stage + '\n' + harness.fixture.output);
  throw error;
} finally {
  if (browser) await browser.close().catch(() => {});
  await harness.close();
}
