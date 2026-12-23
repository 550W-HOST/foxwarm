// The installation behind the hero recording: a disposable Main, two CLI Nodes and a broken site.
// Everything runs for real (model, commands, Nodes, approval); Tidepool and its files are fictional.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { demoToken, repoRoot, startMain, stopMain } from '../../packages/webui/demo/scripts/main-host.mjs'

export const sleep = ms => new Promise(done => setTimeout(done, ms))
export const token = demoToken
export const WEB_NODE = 'web-server'
export const BUILD_NODE = 'build-box'
export const AGENT = 'tidepool'
const fixtures = resolve(import.meta.dirname, 'fixtures')

// What the user types, how the conversation is titled and what the Agent remembers about its machines.
export const copy = {
  zh: {
    locale: 'zh-CN',
    title: 'Tidepool',
    message: '官网报 502，查一下原因。顺便在构建机上把 1.8 的测试跑一遍。',
    rule: '在线上服务器运行命令',
    memory: `# Tidepool

- Tidepool 是一个订阅计费网站。用户常在手机上看消息：结论在前，不用表格和标题。
- 所有会话都用中文思考、中文汇报、中文回复。
- 节点 \`web-server\` 是线上服务器，工作目录就是网站目录：\`logs/\`、\`config/\`、\`CHANGES.md\`。文件可以直接读和改；在上面运行命令要等用户批准，所以排查时只用 \`read\`，不要运行命令。
- 节点 \`build-box\` 是构建机，工作目录就是 1.8 版的代码，测试命令是 \`npm test -s\`，要跑半分钟左右：\`timeout\` 设 60，在默认目录运行，不带 \`cwd\`。
- 互不相关的事分给子会话同时做：在同一次回复里一起创建，每个子会话放在对应的节点上（\`node\` 参数），\`suffix\` 用 \`web\`、\`build\` 这样的短词，显示名写成“排查 502”“跑 1.8 测试”这样的短语。用 \`message\` 交代任务，一两句话，不建 Task。派完后直接等两边的汇报，不用另外说明。
- 子会话做完后只用 \`send_to_session\` 向父会话汇报一次，两句话以内。
- 改网关配置后要重启才生效。重启由协调的会话来做：在 \`web-server\` 上单独运行 \`./restart.sh\`，只给命令和说明，不带 \`cwd\` 和 \`timeout\`。它会重启网关并检查首页，不需要再做别的检查。
- 最后的回复不超过三行：原因、处理结果、测试结果。
`,
  },
  en: {
    locale: 'en',
    title: 'Tidepool',
    message: 'The site is returning 502. Find out why. And run the 1.8 tests on the build box.',
    rule: 'Command on the live server',
    memory: `# Tidepool

- Tidepool is a subscription billing site. The user often reads on a phone: put the result first, no tables or headings.
- Node \`web-server\` is the live server; its working directory is the site: \`logs/\`, \`config/\`, \`CHANGES.md\`. Files can be read and edited directly. Commands there wait for the user's approval, so investigate with \`read\` only and don't run commands.
- Node \`build-box\` is the build machine; its working directory is the 1.8 code, tested with \`npm test -s\` in the default directory, without \`cwd\`. The tests take about half a minute: set \`timeout\` to 60.
- Give unrelated jobs to child Sessions that work at the same time: create them together in one reply, each on its own Node (the \`node\` argument), with a one-word \`suffix\` such as \`web\` or \`build\` and a short display name such as "Investigate the 502" or "Run the 1.8 tests". Put the assignment in \`message\`, in one or two sentences; don't create Tasks. Then wait for both reports without a separate note to the user.
- A child Session reports once to its parent with \`send_to_session\`, in at most two sentences.
- A gateway config change takes effect after a restart. The coordinating Session does the restart: run \`./restart.sh\` on \`web-server\`, on its own, with only the command and a summary, no \`cwd\` or \`timeout\`. It restarts the gateway and checks the home page; no other check is needed.
- The final reply has at most three lines: cause, what was done, test result.
`,
  },
}

/** Forwards model requests unchanged, at most `limit` at a time: some endpoints reject more, and Main would show a retry. */
async function modelQueue({ baseUrl, apiKey }, limit) {
  let active = 0
  const queue = []
  const enter = () => active < limit ? (active++, Promise.resolve()) : new Promise(done => queue.push(done))
  const leave = () => { const next = queue.shift(); if (next) next(); else active-- }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    await enter()
    try {
      const answer = await fetch(baseUrl + request.url, { method: request.method, headers: { 'content-type': 'application/json', accept: request.headers.accept ?? '*/*', authorization: `Bearer ${apiKey}` }, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })
      response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' })
      if (answer.body) for await (const chunk of answer.body) response.write(chunk)
      response.end()
    } catch (error) {
      response.destroy(error)
    } finally { leave() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close() } }
}

/** Starts one service process of the fictional site; the returned group is killed at the end. */
function service(cwd, script) {
  return spawn(process.execPath, [script], { cwd, detached: true, stdio: 'ignore' })
}

export async function startScenario({ lang, root = '/tmp/tidepool', model, log = () => {} }) {
  const text = copy[lang]
  await rm(root, { recursive: true, force: true })
  const site = join(root, 'site'), build = join(root, 'build'), dataRoot = join(root, 'main')
  await cp(join(fixtures, 'site'), site, { recursive: true })
  await cp(join(fixtures, 'build'), build, { recursive: true })
  await chmod(join(site, 'restart.sh'), 0o755)
  for (const directory of ['logs', 'run']) await mkdir(join(site, directory), { recursive: true })
  await mkdir(join(dataRoot, 'state'), { recursive: true })

  // Commands on the live server ask first; everything else on both Nodes is allowed.
  await writeFile(join(dataRoot, 'state/tool-authorization.yaml'), JSON.stringify({
    version: 1, defaultAction: 'allow',
    rules: [{ id: 'live-server', tool: { source: 'node', name: 'exec' }, node: WEB_NODE, action: 'ask', reason: text.rule }],
  }, null, 2))
  const models = await modelQueue(model, model.concurrency)
  await writeFile(join(dataRoot, 'state/models.yaml'), JSON.stringify({
    default: `cloud/${model.name}`,
    providers: { cloud: { providerType: 'openai-responses', baseUrl: models.url, apiKey: 'relay', websocket: false, asyncCompact: false, contextWindow: 200000, models: [model.name] } },
  }, null, 2))

  const children = []
  const host = await startMain({ dataRoot, models: false, log })
  try {
    // Two separate CLI Node processes, each with its own credential and working directory.
    for (const [id, cwd] of [[WEB_NODE, site], [BUILD_NODE, build]]) {
      const { authToken } = await host.api('POST', '/nodes/onboarding/create', { baseUrl: host.baseUrl, nodeId: id })
      const cli = join(repoRoot, 'dotnet/Foxwarm.CliNode/bin/Debug/net10.0/Foxwarm.CliNode.dll')
      const state = join(root, 'nodes', id)
      await mkdir(state, { recursive: true })
      const env = { ...process.env, FOXWARM_AGENT_DIR: cwd, FOXWARM_AGENTS_DIR: join(state, 'agents'), FOXWARM_DATA_DIR: state, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1', TZ: 'UTC', npm_config_update_notifier: 'false', PATH: `${process.execPath.replace(/\/node$/, '')}:${process.env.PATH}` }
      const child = spawn(join(process.env.DOTNET_ROOT, 'dotnet'), [cli, '--host', host.baseUrl, '--id', id, '--auth-token', authToken, '--credentials-file', join(state, 'credentials.json'), '--no-local-trigger'], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stdout.on('data', bytes => log(`[${id}] ${bytes}`)); child.stderr.on('data', bytes => log(`[${id}] ${bytes}`))
      children.push(child)
    }
    for (let attempt = 0; ; attempt++) {
      const listed = JSON.stringify(await host.api('GET', '/nodes'))
      if ([WEB_NODE, BUILD_NODE].every(id => new RegExp(`"${id}"`).test(listed)) && !/"(status|state)":"offline"/i.test(listed)) break
      if (attempt > 100) throw new Error('Nodes did not come online: ' + listed)
      await sleep(200)
    }
    // The outage: the app moved to port 3100 in 1.7.2, the gateway still forwards to 3000.
    children.push(service(site, 'bin/app.mjs'), service(site, 'bin/gateway.mjs'))
    await sleep(600)
    let visiting = true
    const visitors = (async () => {
      const pages = ['/', '/pricing', '/login', '/invoices']
      for (let index = 0; visiting; index++) { await fetch('http://localhost:8080' + pages[index % pages.length]).catch(() => {}); await sleep(index < 6 ? 150 : 5000) }
    })()
    if ((await fetch('http://localhost:8080/')).status !== 502) throw new Error('The site is not failing as intended.')

    await host.api('POST', '/agents', { agentId: AGENT, displayName: 'Tidepool', defaultNode: WEB_NODE })
    const memory = join(dataRoot, 'agents', AGENT, 'memory')
    await mkdir(memory, { recursive: true })
    await writeFile(join(memory, 'MEMORY.md'), text.memory)
    const sessionId = `${AGENT}/site`
    await host.api('POST', '/sessions', { agentId: AGENT, sessionId: 'site' })
    await host.api('POST', `/sessions/${encodeURIComponent(sessionId)}/name`, { name: text.title })
    return {
      host, root, site, build, dataRoot, sessionId, text,
      async close({ keep = false } = {}) {
        visiting = false
        await visitors
        for (const child of children) { try { process.kill(-child.pid, 'SIGTERM') } catch {} }
        try { process.kill(Number(await readFile(join(site, 'run/gateway.pid'), 'utf8')), 'SIGTERM') } catch {}
        await stopMain(host)
        models.close()
        if (!keep) await rm(root, { recursive: true, force: true })
      },
    }
  } catch (error) {
    for (const child of children) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
    await stopMain(host)
    models.close()
    throw error
  }
}

export const defaultModel = {
  name: process.env.HERO_MODEL || 'deepseek-v4.1-flash',
  baseUrl: process.env.HERO_MODEL_URL,
  apiKey: process.env.HERO_MODEL_KEY || 'x',
  concurrency: Number(process.env.HERO_MODEL_CONCURRENCY || 2),
}
