// Shared test fixture: a local HTTP site and a Chromium launcher for this environment.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { locateChromium } from '../src/chromium.js';

export async function startSite() {
  const stalled = Promise.withResolvers();
  const server = http.createServer((request, response) => {
    if (request.url === '/stall') {
      stalled.resolve();
      return;
    }
    response.setHeader('Content-Type', 'text/html');
    response.end(request.url === '/second' ? '<title>Second page</title>' : `
      <title>Fixture home</title>
      <input id="controlled" aria-label="Controlled">
      <p id="mirror"></p><a id="go" href="/second">Go second</a>
      <script>
        controlled.addEventListener('input', () => { mirror.textContent = 'mirror:' + controlled.value; });
      </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    stalled: stalled.promise,
    url: (route = '/') => `http://127.0.0.1:${server.address().port}${route}`,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

// Environments that cannot create Chromium's sandbox (containers, restricted user namespaces)
// select a launcher through the standard executable variable. This is test-owned setup; the
// product never adds sandbox-disabling flags itself.
//
// The environment is ready once the selected launcher has started Chromium and rendered a page.
// The first start on a machine can take tens of seconds while Chromium's files are first read from
// disk (a fresh CI runner), and the tests' per-call budgets measure work in a browser that has
// already started once, so that cost belongs to this setup step, with its own bound.
const STARTUP_MS = 60000;

async function rendersPage(executablePath) {
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    pipe: true,
    timeout: STARTUP_MS,
    protocolTimeout: STARTUP_MS,
  });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><title>Ready</title><p>ready</p>', { timeout: STARTUP_MS });
    await page.screenshot({ type: 'png' });
  } finally {
    await browser.close();
  }
}

let environment;
export async function browserEnvironment() {
  if (environment) return environment;
  const found = locateChromium(process.env);
  if (!found.path) return (environment = { env: process.env, available: false, reason: found.reason });
  try {
    await rendersPage(found.path);
    return (environment = { env: process.env, available: true });
  } catch {
    const directory = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fw-browser-wrapper-'));
    const wrapper = path.join(directory, 'chromium-wrapper.sh');
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${found.path}" --no-sandbox "$@"\n`, { mode: 0o755 });
    await rendersPage(wrapper);
    return (environment = {
      env: { ...process.env, PUPPETEER_EXECUTABLE_PATH: wrapper },
      available: true,
      wrapper,
    });
  }
}
