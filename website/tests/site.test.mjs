import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { unpackSnapshot } from '../../packages/webui/demo/src/pack.mjs';

const repository = path.resolve(import.meta.dirname, '../..');
const dist = path.resolve(import.meta.dirname, '../dist');
const origin = 'https://foxwarm.net';
const read = file => readFile(path.join(dist, file), 'utf8');
const docs = ['quick-start', 'how-it-works', 'installing', 'model-setup', 'model-options',
  'history-search', 'agents-sessions-memory', 'tools-skills-mcp', 'mcp-inbound', 'nodes',
  'node-previews', 'acp', 'channels', 'delegation', 'timers', 'webhooks', 'webui', 'access-control', 'what-is-enforced', 'secrets',
  'typescript-migration', 'data-upgrades-backups', 'agent-transfers', 'faq', 'cloud'];

async function* htmlFiles(dir = '') {
  for (const entry of await readdir(path.join(dist, dir), { withFileTypes: true })) {
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) yield* htmlFiles(file);
    else if (file.endsWith('.html')) yield file;
  }
}

function target(pathname) {
  const file = pathname.slice(1);
  return path.posix.extname(file) ? file : path.posix.join(file, 'index.html');
}

const demoRoute = '/demo/';
const noindex = /<meta name="robots" content="noindex(?:, nofollow)?"/i;

test('stable public routes and language feeds are published', async () => {
  const sitemap = await read('sitemap-0.xml');
  for (const locale of ['', '/zh']) {
    const routes = ['/', '/features/', '/docs/', '/blog/', ...docs.map(slug => `/docs/${slug}/`)];
    for (const suffix of routes) {
      const route = locale + suffix;
      const html = await read(target(route));
      // Starlight marks untranslated fallback pages noindex; the default locale is canonical.
      if (!locale) {
        assert.ok(html.includes(`<link rel="canonical" href="${origin}${route}"`), route);
        assert.ok(sitemap.includes(`<loc>${origin}${route}</loc>`), route);
      }
    }
    const home = await read(target(locale + '/'));
    for (const route of ['/docs/', '/blog/', demoRoute]) {
      assert.ok(home.includes(`href="${route === demoRoute ? route : locale + route}"`), `${locale}/ links to ${route}`);
    }
    const rss = await read(`${locale}/blog/rss.xml`);
    assert.match(rss, /<rss\s+version="2\.0"/);
    assert.ok(rss.includes(`${origin}${locale}/blog/`));
  }
  assert.ok((await stat(path.join(dist, 'pagefind/pagefind.js'))).isFile());
  assert.match(await read('404.html'), noindex);
  assert.doesNotMatch(sitemap, /\/(demo|404)\//);
  assert.doesNotMatch(await read('robots.txt'), /^Disallow:.*\/demo/m);
});

test('site links, anchors and recorded demo links resolve in the production build', async () => {
  const files = new Map();
  for await (const file of htmlFiles()) files.set(file, await read(file));
  const recorded = new Set(unpackSnapshot(JSON.parse(await readFile(
    path.join(repository, 'packages/webui/demo/fixtures/snapshot.json'), 'utf8',
  ))).sessions);
  assert.ok(files.has('demo/index.html'));
  const missing = [];
  for (const [file, html] of files) {
    if (file.startsWith('demo/')) {
      assert.match(html, noindex, file);
      continue;
    }
    for (const [, url] of html.matchAll(/\b(?:href|src)="(\/(?!\/)[^"]*|#[^"]+)"/g)) {
      const { pathname, hash } = new URL(url, `${origin}/${file}`);
      const destination = target(pathname);
      const id = decodeURIComponent(hash.slice(1));
      if (pathname === demoRoute && id.startsWith('session/')) {
        if (!recorded.has(id.slice('session/'.length))) missing.push(`${file} -> ${url}`);
      } else if (!files.has(destination) && !await stat(path.join(dist, destination)).then(s => s.isFile(), () => false)) {
        missing.push(`${file} -> ${url}`);
      } else if (id && !['_top', 'main'].includes(id) && !files.get(destination)?.includes(`id="${id}"`)) {
        missing.push(`${file} -> ${url}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('the hero recording ships every view, small enough for a homepage', async () => {
  for (const locale of ['', '/zh']) {
    const home = await read(target(`${locale}/`));
    const { duration, beats, stills } = JSON.parse(/data-timeline="([^"]+)"/.exec(home)[1].replaceAll('&quot;', '"').replaceAll('&#34;', '"'));
    assert.ok(duration >= 20 && duration <= 30, `${locale}/ recording lasts ${duration}s`);
    assert.deepEqual([beats.length, stills.length, beats[0]], [4, 4, 0]);
    for (const theme of ['light', 'dark']) {
      const videos = [...home.matchAll(new RegExp(`data-${theme}="([^"]+\\.mp4)"`, 'g'))].map(match => match[1]);
      assert.equal(videos.length, 2, `${locale}/ ${theme} videos`);
      const sizes = await Promise.all(videos.map(async file => (await stat(path.join(dist, file))).size));
      assert.ok(sizes.reduce((sum, size) => sum + size) < 2_000_000, `${locale}/ ${theme} videos are ${sizes.join(' + ')} bytes`);
    }
  }
});

test('each homepage story is short, described in words and ends in the demo', async () => {
  for (const locale of ['', '/zh']) {
    const home = await read(target(`${locale}/`));
    const stories = home.split('data-scene="').slice(1);
    assert.equal(stories.length, 3, `${locale}/ stories`);
    for (const story of stories) {
      const { duration } = JSON.parse(story.slice(0, story.indexOf('"')).replaceAll('&quot;', '"').replaceAll('&#34;', '"'));
      assert.ok(duration >= 10 && duration < 20, `${locale}/ story lasts ${duration}s`);
      assert.match(story, /href="\/demo\/#session\//);
      assert.match(story, /class="visually-hidden">[^<]{60,}/);
    }
  }
});

test('the page the permission settings link to keeps its anchors', async () => {
  for (const locale of ['', '/zh']) {
    const page = await read(target(`${locale}/docs/what-is-enforced/`));
    for (const id of ['enforced', 'instructions', 'commands']) assert.ok(page.includes(`id="${id}"`), `${locale} ${id}`);
  }
});

test('installer files and app download routes are usable at their public paths', async () => {
  for (const source of ['install-foxwarm.sh', 'install-foxwarm.ps1', 'docker/seccomp-chromium.json']) {
    assert.deepEqual(await readFile(path.join(dist, path.basename(source))), await readFile(path.join(repository, source)));
  }
  const redirects = {
    'android': 'https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-android-node.apk',
    'node/windows': `${origin}/downloads/foxwarm-node-win-x64-setup-latest-v3.exe`,
    'node/macos': `${origin}/downloads/foxwarm-node-osx-arm64-latest-v3.zip`,
  };
  for (const [route, url] of Object.entries(redirects)) {
    assert.ok((await read(`${route}/index.html`)).includes(`content="0;url=${url}"`), route);
  }
  const fingerprint = (await readFile(path.join(repository, 'packages/android-node/release-certificate.sha256'), 'utf8')).trim();
  for (const locale of ['', '/zh']) {
    const guide = await read(target(`${locale}/docs/installing/`));
    for (const fragment of ['src="/android-download.svg"', fingerprint, 'id="node-app-windows"', 'id="node-app-macos"']) {
      assert.ok(guide.includes(fragment), `${locale} installing guide: ${fragment}`);
    }
  }
});
