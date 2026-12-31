import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

// The module reads the deployment path from window.location when it loads.
async function loadModule(relativePath, pathname = '/base/') {
  globalThis.window = { location: { pathname, origin: 'https://tenant.example' } }
  globalThis.location = globalThis.window.location
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`)
}

const previews = await loadModule('../src/nodePreviews.ts')
const { parseLocalPage } = await loadModule('../src/localPages.ts')

test('preview-enter accepts a preview hostname and a single-slash local path', () => {
  assert.deepEqual(previews.parsePreviewEnterQuery('?host=abc123--acme.preview.cloud.example&path=%2Fapp%3Fx%3D1'), { host: 'abc123--acme.preview.cloud.example', path: '/app?x=1' })
  assert.deepEqual(previews.parsePreviewEnterQuery('?host=ABC.Preview.Example'), { host: 'abc.preview.example', path: '/' })
  assert.deepEqual(previews.parsePreviewEnterQuery('?host=abc.preview.example&path=/'), { host: 'abc.preview.example', path: '/' })
})

test('preview-enter refuses hosts and paths that could leave the preview', () => {
  for (const search of [
    '', '?path=/', '?host=', '?host=localhost', '?host=evil.example:443', '?host=https://evil.example',
    '?host=evil.example/x', '?host=user@evil.example', '?host=-a.example', '?host=a..example',
    '?host=a.example&host=b.example', '?host=a.example&path=/&path=/x',
    '?host=a.example&path=//evil.example', '?host=a.example&path=/%5Cevil.example', '?host=a.example&path=%5C%5Cevil',
    '?host=a.example&path=https://evil.example', '?host=a.example&path=evil', '?host=a.example&path=',
    '?host=a.example&path=/a%0Ab', '?host=a.example&path=/a%09b', '?host=a.example&path=/a%7Fb',
  ]) assert.equal(previews.parsePreviewEnterQuery(search), null, search)
})

test('a grant URL is followed only to the grant consumer on the preview origin', () => {
  const preview = 'https://abc.preview.example/'
  const grant = 'https://abc.preview.example/__foxwarm/preview/enter?grant=g1'
  assert.equal(previews.acceptedGrantUrl(grant, preview), grant)
  assert.equal(previews.acceptedGrantUrl(grant, preview, 'abc.preview.example'), grant)
  assert.equal(previews.acceptedGrantUrl('http://abc.preview.example:8080/__foxwarm/preview/enter?grant=g', 'http://abc.preview.example:8080/', 'ABC.preview.example'), 'http://abc.preview.example:8080/__foxwarm/preview/enter?grant=g')
  for (const [url, previewUrl, host] of [
    ['https://evil.example/__foxwarm/preview/enter?grant=g', preview, undefined],
    ['https://evil.example/__foxwarm/preview/enter?grant=g', 'https://evil.example/', 'abc.preview.example'],
    ['https://abc.preview.example:444/__foxwarm/preview/enter?grant=g', preview, undefined],
    ['http://abc.preview.example/__foxwarm/preview/enter?grant=g', preview, undefined],
    ['https://abc.preview.example/elsewhere?grant=g', preview, undefined],
    ['https://abc.preview.example/__foxwarm/preview/enter', preview, undefined],
    ['https://u:p@abc.preview.example/__foxwarm/preview/enter?grant=g', preview, undefined],
    ['javascript:alert(1)//__foxwarm/preview/enter?grant=g', 'javascript:alert(1)', undefined],
    ['/__foxwarm/preview/enter?grant=g', preview, undefined],
    [42, preview, undefined],
    [grant, null, undefined],
  ]) assert.equal(previews.acceptedGrantUrl(url, previewUrl, host), null, String(url))
})

test('Ports is offered for online Nodes that advertise port-tunnel, and for master when listed', () => {
  const node = (id, extra = {}) => ({ id, type: 'cli-node', displayName: id, online: true, services: { 'port-tunnel': 1 }, protocolStatus: 'compatible', ...extra })
  const on = previews.parseNodePreviewSupport({ previews: true, nodes: [{ id: 'master' }, { id: 'box' }] })
  assert.deepEqual(on, { enabled: true, master: true })
  assert.deepEqual(previews.parseNodePreviewSupport({ nodes: [{ id: 'master' }] }), { enabled: false, master: true })
  assert.deepEqual(previews.parseNodePreviewSupport({ previews: true, nodes: [{ id: 'box' }] }), { enabled: true, master: false })
  assert.equal(previews.canPreviewNode(node('box'), on), true)
  assert.equal(previews.canPreviewNode(node('master', { services: {} }), on), true)
  assert.equal(previews.canPreviewNode(node('master', { services: {} }), { enabled: true, master: false }), false)
  assert.equal(previews.canPreviewNode(node('box'), { enabled: false, master: true }), false)
  assert.equal(previews.canPreviewNode(node('box', { services: { 'vscode-fs': 1 } }), on), false)
  assert.equal(previews.canPreviewNode(node('box', { online: false }), on), false)
  assert.equal(previews.canPreviewNode(node('box', { unavailable: true }), on), false)
  assert.equal(previews.canPreviewNode(node('box', { protocolStatus: 'upgrade-required' }), on), false)
})

test('port answers are validated, merged across address families and sorted', async () => {
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push([String(url), init?.method || 'GET'])
    return new Response(JSON.stringify({
      ports: [{ port: 8080, family: 'ipv6' }, { port: 5173, family: 'ipv4', processName: 'node' }, { port: 8080, family: 'ipv4', processName: 'python3' }, { port: 0, family: 'ipv4' }, { port: 'x' }],
      previews: [{ id: 'b', node: 'box', port: 8080, url: 'https://b.preview.example/' }, { id: 'a', node: 'box', port: 5173, url: 'https://a.preview.example/' }, { id: 'bad' }],
      discoverySupported: true,
    }), { status: 200 })
  }
  const result = await previews.fetchNodePorts('team/box')
  assert.deepEqual(requests, [['/base/api/nodes/team%2Fbox/ports', 'GET']])
  assert.deepEqual(result.ports, [{ port: 5173, family: 'ipv4', processName: 'node' }, { port: 8080, family: 'ipv4', processName: 'python3' }])
  assert.deepEqual(result.previews.map(preview => preview.id), ['a', 'b'])
  assert.equal(result.discoverySupported, true)
})

test('failed requests keep their status and code for visible messages', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Preview limit reached', code: 'limit', limit: 'previews' }), { status: 429 })
  await assert.rejects(previews.createNodePreview('box', 5173), error => error.status === 429 && error.code === 'limit')
  assert.equal(previews.previewErrorKey(new previews.PreviewRequestError('x', 429, 'limit'), 'fallback'), 'previews.limit')
  assert.equal(previews.previewErrorKey(new previews.PreviewRequestError('x', 404, 'NodeUnavailable'), 'fallback'), 'previews.nodeUnavailable')
  assert.equal(previews.previewErrorKey(new previews.PreviewRequestError('x', 500), 'fallback'), 'fallback')
  assert.equal(previews.previewErrorKey(new Error('network'), 'fallback'), 'fallback')
})

test('the preview-enter document shares the WebUI API base and continues sign-in to itself', async () => {
  const atRoute = await loadModule('../src/config.ts', '/base/preview-enter')
  assert.equal(atRoute.API_BASE_PATH, '/base/api')
  assert.equal((await loadModule('../src/config.ts', '/preview-enter')).API_BASE_PATH, '/api')
  assert.equal((await loadModule('../src/config.ts', '/base/')).API_BASE_PATH, '/base/api')
  assert.equal(previews.isPreviewEnterPath('/base/preview-enter'), true)
  assert.equal(previews.isPreviewEnterPath('/base/preview-enter/x'), false)

  const auth = await loadModule('../src/browserAuth.ts', '/base/preview-enter')
  globalThis.location = { pathname: '/base/preview-enter', search: '?host=a.preview.example&path=%2Fx' }
  assert.equal(auth.signedInDestination(), '/base/preview-enter?host=a.preview.example&path=%2Fx')
  assert.equal(auth.browserAuthPath(), '/base/')
  globalThis.location = { pathname: '/base/', search: '?ignored=1' }
  assert.equal(auth.signedInDestination(), './')
})

test('a page on the machine’s own address is recognised with its port, path and fragment', () => {
  assert.deepEqual(parseLocalPage('http://localhost:5173/pricing?plan=team#faq'), { port: 5173, path: '/pricing?plan=team', hash: '#faq' })
  assert.deepEqual(parseLocalPage('http://127.0.0.1:8080'), { port: 8080, path: '/', hash: '' })
  assert.deepEqual(parseLocalPage('http://0.0.0.0:3000/'), { port: 3000, path: '/', hash: '' })
  assert.deepEqual(parseLocalPage('http://[::1]:4000/a'), { port: 4000, path: '/a', hash: '' })
  assert.deepEqual(parseLocalPage('http://localhost:3000/a%20b'), { port: 3000, path: '/a%20b', hash: '' })
  assert.deepEqual(parseLocalPage('http://localhost/'), { port: 80, path: '/', hash: '' })
  for (const href of ['https://localhost:5173/', 'http://localhost.example:5173/', 'http://192.168.1.5:5173/', 'http://u:p@localhost:5173/', 'http://localhost:5173//evil.example', 'localhost:5173', '/docs', 'http://localhost:0/', '',
    'http://localhost:3000/ (example)', 'http://localhost:3000/ and http://localhost:3001/'])
    assert.equal(parseLocalPage(href), null, href)
})

test('likely web pages lead with previewed ports; known services and the overflow are other ports', () => {
  const port = (number, processName) => ({ port: number, family: 'ipv4', ...(processName ? { processName } : {}) })
  const preview = number => ({ id: `p${number}`, node: 'box', port: number, url: 'http://x.preview.test/' })
  const group = (ports, previewed, shown = 5, discoverySupported = true) => {
    const { pages, others } = previews.groupNodePorts({ ports, previews: previewed.map(preview), discoverySupported }, shown)
    return [pages.map(item => item.port), others.map(item => item.port)]
  }
  assert.deepEqual(group([port(22, 'sshd'), port(3000, 'node'), port(5432), port(8000, 'python3'), port(15432, 'postgres')], [8000]), [[8000, 3000], [22, 5432, 15432]])
  assert.deepEqual(group([port(3000), port(3001), port(3002)], [3002], 2), [[3002, 3000], [3001]])
  // A stopped page isn't listed where the Node lists its ports, and is all that is known elsewhere.
  assert.deepEqual(group([port(3000)], [4000]), [[3000], []])
  assert.deepEqual(group([], [4000], 5, false), [[4000], []])
})
