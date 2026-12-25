import { docsPath, featuresPath, githubUrl, hostedGuide } from './home';
import type { LandingStrings } from './landing.zh';

const docs = (page: string) => docsPath('en', page);

export const landingEn: LandingStrings = {
  meta: {
    title: 'Foxwarm — Step away. Your machines keep working.',
    description: 'An open-source, self-hosted AI agent platform. Start on one computer, connect more machines and hand out work from your phone. Actions you set to require approval wait for your OK.'
  },
  nav: { swarm: 'Delegation', features: 'How it works', devices: 'Devices', permissions: 'Permissions', secrets: 'Secrets' },
  hero: {
    eyebrow: 'An open-source, self-hosted AI agent platform',
    title: ['Step away.', 'Your machines ', 'keep working.'],
    lede: 'Start on one computer. Connect more, then send one message from your phone: “Find out why the site’s returning 502s and run the tests on the build machine.” Set restarts to require approval and the agent waits for your OK.',
    actions: { desktop: 'Get the desktop app', server: 'Set up a server', demo: 'Watch a replay' },
    facts: ['MIT license', 'Choose your models', 'Set permissions'],
    demoNote: 'The demo replays recorded sessions and tool calls. Read-only.'
  },
  recording: {
    beats: ['One message from your phone', 'Two machines get to work', 'Restart production? It asks', 'The answer reaches your phone'],
    play: 'Play',
    pause: 'Pause',
    note: 'A real run, with the waiting sped up. Tidepool is a fictional project.',
    description: 'Screen recording: a phone sends “The site is returning 502. Find out why. And run the 1.8 tests on the build box.” Foxwarm opens two child sessions. One reads logs and configuration on web-server while the other runs the tests on build-box. Once the cause is known, the restart command on the live server stops and waits for approval. After a tap on Approve it runs, and the phone receives the cause, the fix and the test result.'
  },
  swarm: {
    title: 'Delegate in layers. Narrow access as you go.',
    lede: 'Foxwarm takes its name from a swarm of foxes. One agent on one computer is enough to start. But picture a hundred agents at work, and nobody can watch every command. So delegation can be handed down too. With your permission, an agent can create others, give them jobs and choose which machines they use. The tool rules set above them still apply, all the way down.',
    ask: 'Say a test script cleans up the wrong directory. Which files should it be able to reach?',
    release: { title: 'Prepare a release', agent: 'Release agent', where: 'Build and test machines', stamp: 'Ask me before deploying' },
    pack: { title: 'Build the package', agent: 'Build agent', where: 'Build machine', may: 'Run the build' },
    verify: { title: 'Verify the package', agent: 'Test agent', where: 'Test machine', may: 'Create a temporary container' },
    install: { title: 'Try the installer', agent: 'Install agent', where: 'Temporary container', may: 'A test copy only' },
    original: 'Original package', copy: 'Test copy', safe: 'Intact', wrong: 'The cleanup script deleted the test copy',
    play: 'Watch the cleanup go wrong', again: 'Watch again',
    close: 'Tool rules decide who can run commands where. The container holds only a copy, so the cleanup script can’t reach the original outside.',
    link: 'See how tool rules work'
  },
  scale: {
    heading: ['From your laptop ', 'to your own AI cloud.'],
    lede: 'Run agents on your laptop, connect your devices to a server, or host workspaces for teams and customers.',
    label: 'Choose a deployment',
    pause: 'Pause animation',
    play: 'Play animation',
    states: [
      {
        id: 'solo', name: 'Desktop',
        title: 'One computer is enough.',
        body: 'Install the app and connect a model. Your agent can work with local files and run commands.',
        action: 'Get the desktop app',
        description: 'Illustration: Foxwarm runs on a laptop, connects to a model API and uses the laptop’s files and command line.'
      },
      {
        id: 'multi', name: 'Devices',
        title: 'One message. Two machines at work.',
        body: 'Send a task from your phone. The server splits it between Linux and Windows, then sends the results back.',
        action: 'Set up a server',
        description: 'Illustration: an always-on Foxwarm server takes requests from computers, phones, chat apps and webhooks. Linux, Windows, Mac, Android, a browser and a NAS can all run tools.'
      },
      {
        id: 'cloud', name: 'Cloud',
        title: 'Run your own agent service.',
        body: 'Give each tenant a space and a subdomain. Manage accounts, models and weekly budgets in one place.',
        action: 'Host Cloud mode yourself',
        description: 'Illustration: three tenant spaces, each with agents, a model budget and execution nodes. The platform uses PostgreSQL and object storage.'
      }
    ],
    art: {
      laptop: 'Laptop', phone: 'Phone', chat: 'Chat apps', webhook: 'Webhook', server: 'Always-on server',
      model: 'Model API', skills: 'Skills · MCP', files: 'Local files', commands: 'Shell',
      linux: 'Linux', windows: 'Windows', mac: 'Mac', android: 'Android', browser: 'Browser', nas: 'NAS / router',
      coreChips: ['Agent', 'Memory', 'Rules'],
      platformChips: ['Accounts', 'Models', 'Budgets'],
      storage: ['PostgreSQL', 'Object storage'],
      spaces: ['Space A', 'Space B', 'Space C'],
      budget: 'Weekly budget'
    }
  },
  hands: {
    title: 'Add a machine without installing another agent.',
    lede: 'Your agents run together on your Foxwarm server. Install the Node client on a new machine and pair it with the server. Your model keys can stay put. When the work moves to another machine, messages and tool calls stay in the same conversation. The server is also where you decide who can do what, and on which machine.',
    link: { label: 'Connect your first machine', href: docs('nodes/') },
    art: {
      usual: 'An agent on each machine', ours: 'Foxwarm: agents in one place, work on both machines',
      machines: ['Dev machine', 'Build machine'], layers: ['Agent', 'Model & MCP settings', 'Local session history'],
      proxy: 'Optional: model & MCP proxy', ties: 'Set up messaging and file transfers',
      server: 'Your Foxwarm server', agents: ['Coding agent', 'Review agent'], config: 'Model & MCP settings', rules: 'Tool rules & approvals',
      result: 'Build machine · 21 tests passed', builtin: 'Built-in messaging and file transfers', node: 'Node', work: ['Edit code', 'Run tests'],
      alt: 'First picture: a dev machine and a build machine each hold an agent, model and MCP settings and a session history. A proxy is an option for keeping keys off both, and messaging and file transfers are set up separately. Second picture: two agents, the model and MCP settings, and tool rules and approvals are on the Foxwarm server. Each machine holds only a Node. One edits code, the other runs tests, and the result, 21 tests passed, returns to the conversation on the server.'
    }
  },
  reach: {
    eyebrow: 'From request to result',
    title: 'Ask from anywhere. Work on the right machine.',
    lede: 'Choose where to send a task and where to run it. Even when you switch machines, your conversation and your agent’s memory stay on the Foxwarm server.',
    ask: 'Where you ask',
    run: 'Where work happens',
    coreItems: ['Agents', 'Sessions', 'Memory', 'Skills', 'Rules'],
    coreFoot: 'Set up models and MCP here',
    entries: [
      { id: 'webui', name: 'Desktop WebUI', via: 'Open a session in your browser' },
      { id: 'desktop', name: 'Desktop app', via: 'Open your server in the desktop app' },
      { id: 'phone', name: 'Mobile WebUI', via: 'Pick up the session on your phone' },
      { id: 'wechat', name: 'WeChat', via: 'Message the bot on WeChat' },
      { id: 'telegram', name: 'Telegram', via: 'Ask in a connected Telegram group' },
      { id: 'work', name: 'WeCom · QQ · Matrix', via: 'Connect a team chat to a session' },
      { id: 'webhook', name: 'Webhook', via: 'An event wakes a designated session' }
    ],
    targets: [
      { id: 'linux', name: 'Linux server', say: 'The site keeps returning 502. Can you find out why?', result: 'The agent checks logs and service health on the server, then reports the cause and suggests a fix.' },
      { id: 'windows', name: 'Windows PC', say: 'Export the quarterly report as a PDF and send it to me.', result: 'Through the Windows Node app, the agent reads the screen, clicks through the export menu and sends back the PDF.' },
      { id: 'mac', name: 'Mac', say: 'Build a new version of our macOS app.', result: 'The agent runs the build with the tools on your Mac and sends the resulting package back to the session.' },
      { id: 'browser', name: 'Browser tab', say: 'Put this week’s new support tickets in a table.', result: 'The agent uses the browser extension to read the tab you shared, where you’re already signed in.' },
      { id: 'docker', name: 'Docker container', say: 'Check that the new release installs cleanly.', result: 'The agent installs the package in a separate container, runs the tests and summarizes the results.' },
      { id: 'shell', name: 'NAS · Shell Node', say: 'How much space is left on my NAS?', result: 'The agent checks disk usage through a Shell Node and lists the volumes with the least free space.' },
      { id: 'android', name: 'Android phone', say: 'Try signing up in the new app on our test phone.', result: 'The Android Node app lets the agent read the screen, tap and type. A phone can give tasks or carry them out.' },
      { id: 'matrix', name: 'Three build machines', say: 'Run the tests on Linux, Windows and macOS.', result: 'Three child sessions run the tests in parallel, one per machine. The lead agent collects the results.' }
    ],
    example: 'Example',
    presets: ['Check a server remotely', 'Control a PC from your phone', 'Test on three platforms', 'Test each release automatically'],
    more: {
      body: 'Other programs can hand over work too. An outside event wakes a session through a webhook, and MCP clients can call Foxwarm directly.',
      links: [{ label: 'Webhooks', href: docs('webhooks/') }, { label: 'Connect an MCP client', href: docs('mcp-inbound/') }]
    }
  },
  team: {
    eyebrow: 'Multi-agent work',
    title: 'One agent coordinates. Several sessions do the work.',
    lede: 'The coordinating agent splits a task into parts, hands them to child sessions and pulls the results together. Each child is a full session with its own history, and it survives restarts.',
    points: [
      { title: 'Who takes it', body: 'The coordinating agent writes a brief for each child session, or lets it start with a copy of the current conversation. Specialist work can go to another agent with its own memory and rules.' },
      { title: 'Where it runs', body: 'Each child session can have its own machine and its own model. Run the tests on the build machine, and match the model to the job.', links: [{ label: 'Model options', href: docs('model-options/') }] },
      { title: 'Where results go', body: 'Children report to the coordinating session, which sums up and replies to you. Open one halfway through to see how it’s going, or add a request. To step in yourself, open a terminal beside the conversation or turn on the VS Code–based editor.', links: [{ label: 'Code and terminal', href: docs('webui/') }] }
    ],
    shot: {
      caption: 'A session from the demo: one child fixes a billing bug on build-box, another goes to a documentation agent to write the customer note, and both reports come back here.',
      note: 'WebUI screenshot · Fictional project · Read-only replay',
      link: 'Open this session in the demo',
      alt: 'A parent session collects reports from the billing fix on build-box and a separate documentation agent.'
    },
    docs: { label: 'Delegate work', href: docs('delegation/') }
  },
  devices: {
    label: 'Choose a device',
    connect: 'Connects with',
    demo: 'See an agent use a build machine in the demo',
    title: 'Put the devices you already own to work.',
    lede: 'Connect a device to your server as a Node. Set up models and MCP on the server once, without entering model keys on each machine.',
    items: [
      { id: 'windows', name: 'Windows', guide: docs('installing/#node-app-windows'), via: 'Foxwarm Node app or CLI', can: 'Use files and run commands. The Windows app can also take screenshots, click and type.' },
      { id: 'mac', name: 'Mac', guide: docs('installing/#node-app-macos'), via: 'Foxwarm Node app or CLI', can: 'Work with files, run commands and use local developer tools.' },
      { id: 'linux', name: 'Linux', via: 'Native CLI', can: 'Work with files, build and deploy. No extra runtime needed on Linux x64.' },
      { id: 'android', name: 'Android', guide: docs('installing/#android-node'), via: 'Android Node app', can: 'Read the screen, tap, type and open apps.' },
      { id: 'browser', name: 'Browser', via: 'Browser extension', can: 'Use the tabs and windows you share, with your existing sign-ins.' },
      { id: 'container', name: 'Container', via: 'Docker', can: 'Run tasks in a separate environment and keep data in mounted directories.' },
      { id: 'nas', name: 'NAS / router', guide: `${githubUrl}/blob/main/docs/node-client.md#shell-only-node`, via: 'Shell Node', can: 'Run commands on devices with POSIX sh, curl and basic system utilities.' },
      { id: 'provider', name: 'Custom', via: 'Node Provider', can: 'Create environments on demand with the capabilities your adapter provides.' }
    ],
    link: { label: 'Set up a Node', href: docs('nodes/') }
  },
  rules: {
    eyebrow: 'Permissions',
    title: 'Same command. Who can just run it?',
    lede: 'Why did the restart in the recording wait for approval? Restarting a service means running a command on a machine. These example rules look at two things: which agent runs it, and on which machine.',
    presets: ['The restart in the recording', 'A command planted in a web page', 'Tests in a container'],
    agentLabel: 'Choose an agent',
    example: 'Example rule',
    nodeLabel: 'Choose a Node',
    tool: 'exec · Run a command',
    admin: 'You (admin)', dev: 'Engineering',
    agents: [
      { id: 'frontend', name: 'Frontend', parent: 'dev' },
      { id: 'qa', name: 'QA', parent: 'dev' },
      { id: 'research', name: 'Research', parent: 'admin' }
    ],
    nodes: [
      { id: 'dev-sandbox', name: 'Dev container' },
      { id: 'test-win', name: 'Windows test PC' },
      { id: 'production', name: 'Production' }
    ],
    results: { allow: 'Allowed', ask: 'Ask first', deny: 'Denied' },
    reasons: {
      'frontend/dev-sandbox': 'The frontend agent can run commands in the dev container.',
      'frontend/test-win': 'Only QA can use the test machine.',
      'frontend/production': 'When the frontend agent runs a command in production, you approve it first. Now try the dev container.',
      'qa/dev-sandbox': 'QA can run commands in the dev container.',
      'qa/test-win': 'QA can run commands on this machine.',
      'qa/production': 'QA cannot run commands on the production server.',
      'research/dev-sandbox': 'The research agent looks things up online. It can’t run commands on any Node.',
      'research/test-win': 'The research agent looks things up online. It can’t run commands on any Node.',
      'research/production': 'A web page tells the agent to run a command in production. This agent has no permission to, so the call is denied.'
    },
    approval: { reason: 'Reason: Command on the production server' },
    note: 'Foxwarm’s rules decide which calls can run. A command runs with the permissions of the account the Node uses, and that environment determines which files and services it can reach.',
    link: { label: 'Access control', href: docs('access-control/') },
    sessions: { body: 'One agent can also split work across several sessions. The same tool rules apply to all of them.', label: 'See a real example', href: `${featuresPath('en')}#collaboration` }
  },
  secrets: {
    eyebrow: 'Secrets and redaction',
    title: 'Keep keys in Foxwarm, out of the conversation.',
    lede: 'API keys and tokens are stored encrypted in Foxwarm. Agents use them by name and never see the values. If a value turns up in output anyway, it is masked.',
    points: [
      { title: 'Configuration holds only names', body: 'Save API keys and tokens in Management › Secrets. Model, channel and MCP settings refer to them by name instead of holding the value.' },
      { title: 'Commands get them as variables', body: 'When an agent runs a command, it can pass secrets to it as environment variables. The values reach only that command’s environment, not the conversation.' },
      { title: 'Agents ask you for missing keys', body: 'When an agent needs a key it doesn’t have, it can ask you for it. You enter it in the WebUI and the value goes straight into the secret store, not into the conversation.' },
      { title: 'Masked wherever they turn up', body: 'When a known secret value appears in tool output, session history, model requests or logs, its name is shown instead. This guards against accidental leaks.' },
      { title: 'Optional: hide personal data from the model', body: 'Connect a detection service, and email addresses, phone numbers, street addresses and similar details become placeholders before text goes to the model provider. Placeholders in the reply are turned back into the original text. Your local history is unchanged.' }
    ],
    sample: {
      note: 'All values in these examples are made up.',
      cards: [
        {
          title: 'Secret masking', state: 'Always on', optional: false, mono: true,
          rows: [
            { kind: 'before', label: 'What the command printed', text: ['DEPLOY_TOKEN=', { mark: 'sk-demo-not-a-real-key-0000' }] },
            { kind: 'after', label: 'What the agent and the history see', text: ['DEPLOY_TOKEN=', { mark: '[[FW_SECRET:deploy-token]]' }] }
          ]
        },
        {
          title: 'Text redaction', state: 'Optional · Off by default', optional: true, mono: false,
          rows: [
            { kind: 'before', label: 'Your message, kept as is in local history', text: ['Send the contract to ', { mark: 'wang.fang@example.com' }, ' and give them ', { mark: '+1 202 555 0142' }, ' for questions.'] },
            { kind: 'after', label: 'What the model provider receives', text: ['Send the contract to ', { mark: '[[PRIVATE_a07b…]]' }, ' and give them ', { mark: '[[PRIVATE_93d2…]]' }, ' for questions.'] },
            { kind: 'restored', label: 'Placeholders in the reply, restored before you see them', text: ['OK, the contract will go to ', { mark: 'wang.fang@example.com' }, '.'] }
          ]
        }
      ]
    },
    link: { label: 'Secrets and privacy', href: docs('secrets/') }
  },
  download: {
    eyebrow: 'Downloads and deployment',
    desktop: 'Desktop', server: 'Server', cloudName: 'Cloud', android: 'Android Node',
    cloud: {
      title: 'Multi-tenant service',
      body: 'Give each team or customer a separate agent workspace.',
      name: 'Host it yourself',
      items: ['A space and subdomain for each tenant', 'Accounts and member invitations', 'Models you provide, with weekly budgets', 'PostgreSQL and object storage', 'Deployment with Docker Compose or Helm'],
      note: 'Run the service on your infrastructure and manage tenants, members and usage.',
      link: { label: 'Read the self-hosting guide', href: hostedGuide }
    }
  },
  close: {
    title: 'Open source. MIT licensed.',
    sub: 'Start with one computer.',
    steps: [
      { title: 'Install Foxwarm', body: 'Get the desktop app or run the install command on your server.' },
      { title: 'Connect a model', body: 'On first launch, choose a provider and enter your API key. OpenAI-compatible APIs, Anthropic and local gateways all work. Change models later in Management › Models.' },
      { title: 'Start a session', body: 'Talk to the default agent. Add Nodes, chat channels and more agents as you go.' }
    ],
    actions: { download: 'Download Foxwarm', docs: 'Read the docs', github: 'GitHub' }
  }
};
