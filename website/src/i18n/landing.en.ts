import { demoLinks, docsPath, githubUrl, hostedGuide } from './home';
import type { LandingStrings } from './landing.zh';

const docs = (page: string) => docsPath('en', page);

export const landingEn: LandingStrings = {
  meta: {
    title: 'Foxwarm — From your laptop to your own AI cloud',
    description: 'An open-source AI agent platform. Run agents on your computer, connect your devices to a server, or host a multi-tenant service for teams and customers.'
  },
  nav: { features: 'How it works', collaboration: 'Teamwork', devices: 'Devices', permissions: 'Permissions' },
  hero: {
    eyebrow: 'Open-source AI agent platform',
    title: ['From your laptop ', 'to your own ', 'AI cloud.'],
    lede: 'Run agents on your laptop, connect your devices to a server, or host workspaces for teams and customers.',
    actions: { desktop: 'Get the app', server: 'Set up a server', demo: 'View demo' },
    facts: ['MIT license', 'Choose your models', 'Set permissions'],
    demoNote: 'Recorded sessions and tool calls. Read-only.'
  },
  scale: {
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
    eyebrow: 'Multi-agent teamwork',
    title: 'Give your agents a project. Watch them work.',
    lede: 'One agent coordinates while others design, build and test. Open any child session to check progress or add a request along the way.',
    badge: 'Illustration', windowTitle: 'Dark mode',
    request: 'Add dark mode, test it on Windows, macOS and Linux, then send the results to the project chat.',
    requestFrom: 'You · WebUI',
    progress: 'Project progress',
    pickLabel: 'Choose a session to see its activity',
    play: 'Play', pause: 'Pause', replay: 'Replay',
    status: { wait: 'Waiting', run: 'Running', done: 'Done' },
    steer: { from: 'You · Phone', text: 'Let it follow the system theme, too.' },
    rows: {
      lead: {
        name: 'Project lead', where: 'Foxwarm server',
        log: [
          'Split the work into design, implementation, tests and review.',
          'Opened two child sessions for design and frontend work.',
          'Passed your new request on to the frontend agent.',
          'Implementation complete. Started Windows and macOS tests.',
          'All three platforms passed. Sent the changes for review.',
          'Posted a summary in the project chat.'
        ]
      },
      design: {
        name: 'UI design', where: 'Browser',
        log: ['Sampled colors from the mockup in your shared tab.', 'Sent the dark palette and component styles to the frontend agent.']
      },
      frontend: {
        name: 'Frontend', where: 'Linux container',
        log: ['Started implementing the dark theme.', 'New request from the lead: follow the system theme.', 'Finished implementation. All Linux tests passed.']
      },
      windows: {
        name: 'Windows QA', where: 'Windows PC',
        log: ['Installed the new build and switched themes on each screen.', 'All visual checks passed. Attached screenshots.']
      },
      mac: {
        name: 'macOS QA', where: 'Mac mini',
        log: ['Checked out the branch, built the app and ran the unit tests.', 'All macOS tests passed.']
      },
      review: {
        name: 'Code review', where: 'Review agent',
        log: ['Read the diff and test reports from all three platforms.', 'Approved the change and suggested one contrast adjustment.']
      }
    },
    summary: {
      title: 'Sent to project chat',
      items: ['Implemented', 'Windows passed', 'macOS passed', 'Linux passed', 'Reviewed']
    },
    real: {
      eyebrow: 'Foxwarm WebUI',
      title: 'Step inside a real workspace.',
      body: 'In this recorded project, one child session tests a billing fix on build-box while a documentation agent writes the customer notice. Open the session tree to follow both threads.',
      link: 'Open this session in the demo',
      caption: 'WebUI screenshot · Fictional project · Read-only replay',
      alt: 'A parent session collects reports from the billing fix on build-box and a separate documentation agent.'
    }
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
