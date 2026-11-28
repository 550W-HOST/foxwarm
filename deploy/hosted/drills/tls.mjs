import { assert, getJson } from './util.mjs'

const list = (api, baseUrl) => api.post('/api/setup/models/list', { providerType: 'openai-responses', baseUrl })

export async function publicTls(env, { api }) {
  // GitHub's public API returns HTTP 404 on /models, or HTTP 403 when an unauthenticated
  // runner IP is rate-limited. Either upstream HTTP status proves the packaged client's
  // TLS handshake with the named host completed. Use a freshly provisioned, credential-free
  // tenant; only the fixed GET leaves it.
  const baseUrl = 'https://api.github.com'
  const result = await list(api, baseUrl)
  const upstreamStatus = result.body?.error === 'Provider model list request failed (404).' ? 404
    : result.body?.error === 'The provider denied access with this API key (403).' ? 403
    : null
  assert(result.status === 502 && upstreamStatus !== null,
    `public HTTPS ${baseUrl}/models: expected upstream HTTP 404 or 403; Setup returned ${result.status} ${JSON.stringify(result.body)}`)
  return { endpoint: baseUrl + '/models', upstreamStatus }
}

export async function chainTls(env, { api }) {
  const counters = () => getJson(env.mockUrl + '/__drill/tls')
  const start = await counters()
  // Fetch the actual AIA URI from the same replica. Its DER body isn't a JSON model list.
  const control = await list(api, 'http://mock-llm:8081')
  const before = await counters()
  assert(control.status === 502 && control.body?.error === 'Provider returned an invalid model list response.' &&
    before.aiaConnections > start.aiaConnections && before.issuerResponses === start.issuerResponses + 1,
    'Setup can reach the exact AIA URI and the listener serves its issuer')
  // Test the incomplete chain first: no previous full-chain success can seed an issuer cache.
  const leaf = await list(api, 'https://mock-llm:8443')
  const after = await counters()
  assert(leaf.status === 502 && leaf.body?.error?.includes("Can't verify the TLS certificate of mock-llm:") &&
    leaf.body.error.includes("doesn't download missing certificates"), `leaf-only Setup result: ${JSON.stringify(leaf)}`)
  assert(after.leafConnections > before.leafConnections && after.leafResponses === 0, 'leaf-only TLS was attempted and served no HTTP response')
  assert(after.aiaConnections === before.aiaConnections, 'no AIA connection while validating the leaf')
  const full = await list(api, 'https://mock-llm:8444')
  const end = await counters()
  assert(full.status === 200 && full.body?.models?.[0]?.id === 'chain-control' && end.fullResponses === 1,
    `the same leaf with the intermediate was trusted: ${JSON.stringify(full)}`)
  assert(end.aiaConnections === before.aiaConnections, 'neither guarded handshake connected to AIA')
  return { control: before, afterLeaf: after, afterFullChain: end, leafError: leaf.body.error }
}
