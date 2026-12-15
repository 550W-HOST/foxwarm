// Explicit qualification: the actual Firefox 153+ toolbar popup of the served package, on an
// owned headed display with classic (non-overlay) scrollbars. Needs FOXWARM_FIREFOX,
// FOXWARM_GECKODRIVER and DISPLAY from an owned Xvfb, for example
//   xvfb-run -a -s '-screen 0 1280x900x24 -nolisten tcp' node packages/webui/test/mainHostFirefoxPopup.e2e.mjs
// FOXWARM_POPUP_EVIDENCE_DIR optionally receives screenshots, metrics and the served ZIP.
import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { until } from './mainHostFixture.mjs';
import { launchFirefox } from './firefoxWebDriver.mjs';
import { createPopupHarness, downloadPackage, runPopupScenario } from './browserPopupScenario.mjs';

assert(process.env.DISPLAY, 'The Firefox toolbar popup closes on focus loss only on a headed, owned display.');
const evidenceDir = process.env.FOXWARM_POPUP_EVIDENCE_DIR;
if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
const harness = await createPopupHarness('firefox-popup');
const WIDGET = 'browser-node_foxwarm_dev-browser-action';
let browser, stage = 'Main startup';
try {
  await harness.fixture.start();
  stage = 'served package';
  const setup = (await harness.fixture.api('POST', '/api/nodes/onboarding/browser', { fallbackUrl: harness.fixture.origin })).body;
  assert.equal(setup.baseUrl, harness.base);
  const pkg = await downloadPackage(harness, 'firefox', setup);
  if (evidenceDir) await copyFile(pkg.zipPath, join(evidenceDir, 'foxwarm-browser-node-firefox.zip'));
  stage = 'Firefox install';
  browser = await launchFirefox(pkg.dir, join(harness.fixture.root, 'geckodriver.log'), {
    headless: false,
    // Classic scrollbars, as on Windows or with "always show scrollbars".
    prefs: {
      'widget.gtk.overlay-scrollbars.enabled': false,
      'widget.non-native-theme.scrollbar.style': 4,
      // Sample sites come from the owned peer; localhost (Main) is never proxied.
      'network.proxy.type': 1,
      'network.proxy.http': '127.0.0.1',
      'network.proxy.http_port': harness.proxyPort,
      'dom.security.https_first': false,
      'dom.security.https_first_schemeless': false,
    },
  });
  assert(Number(browser.version.split('.')[0]) >= 153, 'Firefox 153+ required');
  const view = (fn, ...args) =>
    browser.evaluate(
      { toString: () => `(...args) => { const [w] = chrome.extension.getViews({ type: 'popup' }); if (!w) throw new Error('popup closed'); return (${fn})(w.document, w, ...args); }` },
      ...args,
    );
  const popupCount = () => browser.evaluate(() => chrome.extension.getViews({ type: 'popup' }).length);
  // The browser window holding the open popup, in chrome context.
  const POPUP_WINDOW = `const popupWindow = () => [...Services.wm.getEnumerator('navigator:browser')].find((win) => win.document.querySelector('.webextension-popup-browser'));`;
  const focusPopup = () => browser.chromeEvaluate(new Function(`${POPUP_WINDOW} popupWindow().document.querySelector('.webextension-popup-browser').focus(); return true;`));
  // WebExtension window IDs are the outer window IDs of browser windows.
  const homeWindow = await browser.evaluate(async () => (await chrome.windows.getCurrent()).id);
  assert.equal(await browser.chromeEvaluate(() => window.docShell.outerWindowID), homeWindow);
  // WebDriver key actions reach the window the session drives; a popup in another window gets
  // DOM clicks instead.
  const inHomeWindow = () => browser.chromeEvaluate(new Function(`${POPUP_WINDOW} return popupWindow() === window;`));
  const ui = {
    async open(windowId = homeWindow) {
      assert.equal(await popupCount(), 0);
      const opened = await browser.chromeEvaluate(async (id, windowId) => {
        CustomizableUI.addWidgetToArea(id, CustomizableUI.AREA_NAVBAR);
        const win = [...Services.wm.getEnumerator('navigator:browser')].find((win) => win.docShell.outerWindowID === windowId);
        win.focus();
        const document = win.document;
        const button = document.getElementById(id).querySelector('.unified-extensions-item-action-button');
        button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        button.click();
        for (let attempt = 0; attempt < 100; attempt++) {
          const popup = document.querySelector('.webextension-popup-browser');
          if (popup?.getBoundingClientRect().height > 0) return true;
          await new Promise((done) => setTimeout(done, 100));
        }
        return false;
      }, WIDGET, windowId);
      assert(opened, 'toolbar popup opened');
      await until(async () => view((document) => document.body.dataset.ready === 'true').catch(() => false), 'popup loaded');
    },
    // Focus another browser window: Firefox closes the popup on focus loss.
    async close() {
      const closed = await browser.chromeEvaluate(new Function(`return (async () => {
        ${POPUP_WINDOW}
        const owner = popupWindow();
        const other = owner.OpenBrowserWindow();
        for (let attempt = 0; attempt < 100 && owner.document.querySelector('.webextension-popup-browser'); attempt++)
          await new Promise((done) => setTimeout(done, 50));
        const result = !owner.document.querySelector('.webextension-popup-browser');
        other.close();
        for (let attempt = 0; attempt < 100 && Services.focus.activeWindow !== owner; attempt++)
          await new Promise((done) => setTimeout(done, 50));
        return result;
      })();`));
      assert(closed, 'popup closed on focus loss');
      await until(async () => (await popupCount()) === 0, 'popup document unloaded');
    },
    view,
    extension: browser.evaluate,
    async type(selector, text) {
      await view((document, window, selector) => {
        const input = document.querySelector(selector);
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }, selector);
      await focusPopup();
      await browser.chromeKeys(text);
    },
    async clear(selector) {
      await view((document, window, selector) => { const input = document.querySelector(selector); input.focus(); input.select(); }, selector);
      await focusPopup();
      await browser.chromeKeys('\uE003');
    },
    async press(selector) {
      if (!(await inHomeWindow())) return view((document, window, selector) => document.querySelector(selector).click(), selector);
      await view((document, window, selector) => document.querySelector(selector).focus(), selector);
      await focusPopup();
      await browser.chromeKeys('\uE007');
    },
    async screenshot(file) {
      const png = await browser.chromeEvaluate(new Function(`return (async () => {
        ${POPUP_WINDOW}
        const document = popupWindow().document;
        const popup = document.querySelector('.webextension-popup-browser');
        const bitmap = await popup.browsingContext.currentWindowGlobal.drawSnapshot(null, 2, 'white');
        const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        return canvas.toDataURL('image/png');
      })();`));
      await writeFile(file, Buffer.from(png.split(',')[1], 'base64'));
    },
  };
  stage = 'popup scenario';
  const evidence = await runPopupScenario(harness, ui, { engine: 'firefox', setup, nodeName: 'laptop-firefox', evidenceDir });
  evidence.browser = 'Firefox ' + browser.version;
  evidence.package = pkg.names.sort();
  console.log(JSON.stringify({ browser: evidence.browser, steps: evidence.steps, layout: evidence.layout }, null, 2));
  if (evidenceDir) await writeFile(join(evidenceDir, 'firefox-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
} catch (error) {
  console.error('Firefox popup stage: ' + stage + '\n' + harness.fixture.output);
  throw error;
} finally {
  if (browser) await browser.close();
  await harness.close();
}
