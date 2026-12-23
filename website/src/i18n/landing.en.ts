import { demoLinks, docsPath, githubUrl, hostedGuide } from './home';
import type { LandingStrings } from './landing.zh';

const docs = (page: string) => docsPath('en', page);

export const landingEn: LandingStrings = {
  meta: {
    title: 'Foxwarm — Step away. Your machines keep working.',
    description: 'An open-source, self-hosted AI agent platform. Install it on your own server, connect your machines and hand out work from your phone. Actions you choose to review wait for your approval.'
  },
  nav: { features: 'How it works', collaboration: 'Teamwork', devices: 'Devices', permissions: 'Permissions', secrets: 'Secrets' },
  hero: {
    eyebrow: 'Open source, self-hosted, for developers with several machines',
    title: ['Step away.', 'Your machines ', 'keep working.'],
    lede: 'Foxwarm lives on your own server and puts agents to work on the machines you connect. Send a job from your phone. Anything you’ve told it to check first waits for your OK.',
    actions: { desktop: 'Get the app', server: 'Set up a server', demo: 'View demo' },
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
  scale: {
    eyebrow: 'Deployment',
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
        description: 'Illustration: Foxwarm runs on a laptop, connects to a model API and uses the laptop’s files and command line.'
      },
      {
        id: 'multi', name: 'Devices',
        title: 'One message. Two machines at work.',
        body: 'Send a task from your phone. The server splits it between Linux and Windows, then sends the results back.',
        description: 'Illustration: an always-on Foxwarm server takes requests from computers, phones, chat apps and webhooks. Linux, Windows, Mac, Android, a browser and a NAS can all run tools.'
      },
      {
        id: 'cloud', name: 'Cloud',
        title: 'Run your own agent service.',
        body: 'Give each tenant a space and a subdomain. Manage accounts, models and weekly budgets in one place.',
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
  strip: [
    { label: 'Models', items: ['OpenAI-compatible APIs', 'Anthropic', 'Local gateways'] },
    { label: 'Chat', items: ['Telegram', 'Matrix', 'QQ', 'WeChat', 'WeCom'] },
    { label: 'Integrations', items: ['MCP', 'Webhooks'] },
    { label: 'Platforms', items: ['Windows', 'macOS', 'Linux', 'Android', 'Docker'] }
  ],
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
    presets: ['Check a server remotely', 'Control a PC from your phone', 'Test on three platforms', 'Test each release automatically']
  },
  team: {
    eyebrow: 'Multi-agent work',
    title: 'One agent coordinates. Several sessions do the work.',
    lede: 'The coordinating agent splits a task into parts, hands them to child sessions and pulls the results together. Each child is a full session with its own history, and it survives restarts.',
    points: [
      { title: 'Split the task', body: 'The coordinating agent writes a self-contained brief for each child session. A child can start from that brief alone or with a copy of the current conversation.' },
      { title: 'Run on the right machine', body: 'A child session can run on another Node, for example to test on a build machine. It can also use a different model, or belong to another agent with its own memory and rules.' },
      { title: 'Look in and add requests', body: 'Child sessions are listed under the session that started them. Open any one to see which tools it called and how far it has got. Send it a message and it adjusts to the new request.' },
      { title: 'Track work with Tasks', body: 'A Task records which session owns a piece of work, its progress and its result. When a Task is completed, the session that created it receives the result.' },
      { title: 'Hear when it’s done', body: 'Children report back to the coordinating session, which sums up and replies to you. Turn on Notify when idle for a session, and the browser or desktop app tells you when it finishes.' }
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
    eyebrow: 'Devices and Nodes',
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
    title: 'Your agents. Your machines. Your rules.',
    lede: 'Decide which tools each agent can use and which calls need your approval. A child agent can only work within its parent’s permissions.',
    agentLabel: 'Choose an agent',
    example: 'Example rule',
    nodeLabel: 'Choose a Node',
    tool: 'exec · Run a command',
    admin: 'You (admin)', dev: 'Engineering',
    agents: [
      { id: 'frontend', name: 'Frontend', parent: 'dev' },
      { id: 'qa', name: 'QA', parent: 'dev' },
      { id: 'support', name: 'Support', parent: 'admin' }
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
      'frontend/production': 'The command waits for you to approve or reject it in the WebUI.',
      'qa/dev-sandbox': 'QA can run commands in the dev container.',
      'qa/test-win': 'QA can run commands on this machine.',
      'qa/production': 'QA cannot run commands on the production server.',
      'support/dev-sandbox': 'Support can use the ticketing system’s MCP tools, but has no shell access.',
      'support/test-win': 'Support can use the ticketing system’s MCP tools, but has no shell access.',
      'support/production': 'Support can use the ticketing system’s MCP tools, but has no shell access.'
    },
    approval: { reason: 'Reason: Command on the production server' },
    note: 'Tool rules govern which calls can run. The Node’s operating system and network settings determine which files and services an approved command can reach.',
    link: { label: 'Access control', href: docs('access-control/') }
  },
  secrets: {
    eyebrow: 'Secrets and redaction',
    title: 'Keep keys in Foxwarm, out of the conversation.',
    lede: 'API keys and tokens are stored encrypted in Foxwarm. Agents use them by name and never see the values. If a value turns up in output anyway, it is masked.',
    points: [
      { title: 'Configuration holds only names', body: 'Save API keys and tokens in Management › Secrets. Model, channel and MCP settings refer to them as `${secret:NAME}` instead of holding the value.' },
      { title: 'Commands get them as variables', body: 'When an agent runs a command, it can pass secrets to it as environment variables. The values reach only that command’s environment, not the conversation.' },
      { title: 'Agents ask you for missing keys', body: 'When an agent needs a key it doesn’t have, it can ask you for it. You enter it in the WebUI and the value goes straight into the secret store, not into the conversation.' },
      { title: 'Masked wherever they turn up', body: 'Known secret values, including credentials in configuration and the instance token, are replaced with `[[FW_SECRET:name]]` in tool output, session history, model requests and logs. This guards against accidental leaks; it won’t catch a value that was deliberately altered.' },
      { title: 'Optional: hide personal data from the model', body: 'With a detection service configured (`textRedaction.endpoint`), email addresses, phone numbers, street addresses and similar details are replaced with placeholders before text goes to the model provider. Placeholders in the model’s reply and tool arguments are turned back into the original text. Your local history is unchanged. This is off by default.' }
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
  capabilities: {
    eyebrow: 'Platform features',
    title: 'Build your own agent workspace.',
    memory: {
      title: 'Keep a session going for days',
      body: 'Pick up after a restart. As context fills up, Foxwarm summarizes older messages in layers. Agents can retrieve the originals from the archive when a detail matters.',
      alt: 'An agent retrieves archived command output for a support ticket and quotes the exact line in its reply.',
      docs: { label: 'Compaction and recall', href: docs('history-search/') },
      demo: 'Open in demo'
    },
    items: [
      { id: 'skills', href: docs('tools-skills-mcp/'), title: 'Skills and MCP', body: 'Save workflows as Skills. Connect external tools or expose Foxwarm as an MCP server.' },
      { id: 'toolscript', href: demoLinks.automation, title: 'ToolScript', body: 'Combine tool calls in a short script to cut down on round trips.' },
      { id: 'timers', href: docs('timers/'), title: 'Timers and webhooks', body: 'Schedule check-ins and wake a session when an external event arrives.' },
      { id: 'models', href: docs('model-options/'), title: 'Choose your models', body: 'Use OpenAI-compatible APIs, Anthropic or a local gateway. Pick a different model for each agent or session.' },
      { id: 'code', href: docs('webui/'), title: 'Code and terminal', body: 'Keep a terminal beside your conversation and add a VS Code–based editor in the browser.' }
    ]
  },
  download: {
    eyebrow: 'Downloads and deployment',
    title: 'Start small. Expand when you’re ready.',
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
      { title: 'Connect a model', body: 'On first launch, choose a provider and enter your API key. Change models later in Management › Models.' },
      { title: 'Start a session', body: 'Talk to the default agent. Add Nodes, chat channels and more agents as you go.' }
    ],
    actions: { download: 'Download Foxwarm', docs: 'Read the docs', github: 'GitHub' }
  }
};
