import { blogPath, demoLinks, docsPath } from './home';
import type { FeaturesStrings } from './features.zh';

const docs = (page: string) => docsPath('en', page);

export const featuresEn: FeaturesStrings = {
  meta: {
    title: 'Features — Foxwarm',
    description: 'How a conversation holds up after months of use, how to get a word in while the agent is busy, and who watches CI overnight.'
  },
  title: ['What you notice', 'after a few months.'],
  lede: 'Months into a project, where do you look up an early decision? How do you change course halfway through a task? And who watches the tests at night?',
  toc: {
    label: 'On this page',
    items: [
      { id: 'long-sessions', label: 'Going long' }, { id: 'watch', label: 'Hands off' }, { id: 'fork', label: 'Teamwork' },
      { id: 'redo', label: 'Less redoing' }, { id: 'more', label: 'Day to day' }
    ]
  },
  speakers: { you: 'You', agent: 'Agent', tool: 'Tool' },

  history: {
    id: 'long-sessions',
    title: 'One conversation, March to December.',
    lede: 'The session we build Foxwarm in gathered about 100,000 messages between March and December. One compaction took what the model has to read from about 267,000 tokens to 116,000. To see how something was put at the time, you can still follow the summaries back to the original words.',
    figure: 'How summaries grow, using a chat about invoices',
    rule: 'Each level keeps three blocks at most. One more, and the two oldest merge into a single block a level up.',
    rounds: [
      ['Nearly full. ', 'Messages pile up. By default, compaction begins at 85%.'],
      ['Compact and carry on. ', 'The older part is summarized in the background while work continues.'],
      ['Room again. ', 'The summary moves in and frees a large stretch. The archive below only grows.']
    ],
    phases: { rest: 'Just compacted', grow: 'Messages pile up', write: 'Summary being written, work continues', swap: 'The summary moves in', merge: 'A fourth block on this level, so the two oldest merge', fast: 'Round after round' },
    pending: 'Being summarized', free: 'Unused', line: 'Compact at 85%', zoom: 'Summaries, enlarged', strip: 'Summaries sent to the model · numbers are levels',
    ask: { question: 'Half a day left. How is the credit worked out?', find: 'Find the original words' },
    contextLabel: 'The model’s context, up to its limit',
    recent: 'Recent',
    archiveLabel: 'Archive · open a block',
    oldest: 'Oldest',
    newest: 'Now',
    legend: { fixed: 'System prompt and tools', live: 'Summaries in context', old: 'Merged, kept in the archive', recent: 'Recent messages', raw: 'Every original message, in the archive' },
    controls: { play: 'Play from the start', pause: 'Pause', step: 'Compact once more', slider: 'Number of compactions', jump: 'Jump to' },
    count: ['', ' compactions, ', ' summary blocks'],
    growth: 'Worked out from the rule of three blocks per level: 13 blocks after 100 compactions, 22 after 1,000.',
    curve: 'Summary blocks by number of compactions',
    open: {
      hint: 'Pick a block to see what it was made from, all the way down to the original messages.',
      whole: 'Whole session',
      covers: 'Compactions {a} to {b}',
      coversOne: 'Compaction {a}',
      made: 'Merged from two finer blocks, both still in the archive:',
      raw: 'From the original messages',
      summary: 'Summary',
      block: 'Open B#{id}, a level {level} summary block'
    },
    samples: [
      { summary: 'Plan-change credits now use the exact time left, no longer rounded to days.', raw: [
        { who: 'you', text: 'Ticket 482: a customer went annual at noon and got half a day too little back.' },
        { who: 'tool', text: 'prorate() rounds the time left to whole days before taking the ratio' },
        { who: 'you', text: 'Then use the time that is actually left. An hour counts. No more whole days.' }
      ] },
      { summary: 'Invoice lines are rounded to cents first, then added up.', raw: [
        { who: 'agent', text: 'Adding then rounding and rounding then adding differ by a cent here.' },
        { who: 'you', text: 'Round first. People check these line by line with a calculator.' }
      ] },
      { summary: 'In short months, renewals fall on the last day.', raw: [
        { who: 'agent', text: 'A monthly plan started January 31. When does it renew in February?' },
        { who: 'you', text: 'Last day of the month, then back to the 31st in March. Don’t let it drift to the 28th.' }
      ] },
      { summary: '0.5.0 moved to Thursday to wait for the new tax table.', raw: [
        { who: 'you', text: 'Hold Tuesday’s release. The tax table isn’t final until Wednesday.' },
        { who: 'agent', text: 'Thursday morning, then. The changelog is ready except for the line about tax.' }
      ] }
    ],
    own: {
      body: 'The older part became 15 summary blocks, about 22,000 tokens.',
      bars: [['Before compaction, about 267,000 tokens', 267], ['After, about 116,000 tokens', 116]],
      levels: [8, 6, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 1, 1, 1],
      label: '15 summary blocks, oldest to newest: '
    },
    why: [
      { id: 'decay', title: 'Old things come up less often', body: 'Look up last week’s decision by the day. For one from months ago, find the stretch first, then work down.' },
      { id: 'merge', title: 'A cap on each level slows the growth', body: 'The longer the session, the tighter its old parts are packed. The model only gets a few more blocks to read.' }
    ],
    links: [
      { label: 'See how we replayed this rule on 222 sessions', href: blogPath('en', 'context-timeline') },
      { label: 'See a compacted session in the demo', href: demoLinks.memory },
      { label: 'Compaction and recall in the docs', href: docs('history-search/') }
    ]
  },

  keep: {
    id: 'keep-going',
    title: 'Five small habits keep a session going for months.',
    items: [
      { id: 'append', title: 'New messages go at the end', body: 'New messages are added at the end where possible, so model services with caching can reuse the identical beginning. Compaction rewrites part of it, and later requests build on the new version.' },
      { id: 'async', title: 'It works while it compacts', body: 'By default, the summary is written in the background and the session carries on. Once ready, it moves in between two steps. Whatever arrived in the meantime stays as it was, and nothing is lost.' },
      { id: 'images', title: 'Old screenshots leave in batches', body: 'With OpenAI-style APIs, once screenshots near the limit, a whole batch of old ones leaves together, so earlier content changes less often. A label stays behind, and an image can be opened again.' },
      { id: 'trim', title: 'Ten thousand log lines, trimmed after reading', body: 'When context runs low, old tool output is cut first. The beginning, the end and a reference to the original stay. No model is involved, and the cut only happens if it frees enough room. Otherwise Foxwarm goes straight to a summary.' },
      { id: 'switch', title: 'Change models halfway and keep the conversation', body: 'The new model gets the messages and tool results. It can’t use another model’s private reasoning, so that is left out when sending. The record keeps it, ready for when you switch back.' }
    ],
    art: {
      working: 'Session', writing: 'Summary', merged: 'Moves in', reused: 'Same start', added: 'New', after: 'After compaction', oneByOne: 'One in, one out', batch: 'A batch at a time', edits: ['Earlier content changed 8 times', 'Earlier content changed once'],
      cut: '9,640 lines left out', recall: 'Original: msg#482', record: 'Full record', sent: 'Sent to the new model', talk: 'Message', thinking: 'Reasoning', result: 'Tool result'
    }
  },

  interrupt: {
    id: 'interrupt',
    title: 'Get a word in while it works.',
    lede: 'Say it when you think of it. Your message waits in line until the current step is done, and then the agent carries on with it in mind. The command that’s running isn’t interrupted. If it can wait, have it delivered when the work is done, or leave it for later without waking the session. Until the agent has read a message, you can take it back in the WebUI.',
    points: 'This session is busy fixing tests. Send it something:',
    sends: [
      { id: 'now', text: 'Check euro rounding too.', how: 'Send', note: 'Read after this step' },
      { id: 'idle', text: 'Then update the changelog.', how: 'Send when idle', note: 'Held until the job is finished' },
      { id: 'quiet', text: 'Note: billing review on Friday.', how: 'Send without waking', note: 'If it’s idle, it reads this next time it wakes' },
      { id: 'btw', text: '/btw credits by day or by hour?', how: 'Ask on the side', note: 'Answered separately while work goes on' }
    ],
    restart: 'Start over',
    ui: {
      title: 'Fix the invoice tests', session: 'session tidepool/invoice', node: 'build-box',
      placeholder: 'Message this session', queued: '{n} queued', stop: 'Stop',
      manage: 'Queued message options', sendNow: 'Send now', whenIdle: 'Send when idle', noWake: 'Send without waking', remove: 'Remove from queue',
      heldIdle: 'When idle', heldNoWake: 'Won’t wake', sentIdle: 'Sent when idle', sentNoWake: 'Sent without waking',
      running: 'Running', log: 'Conversation'
    },
    script: {
      ask: 'Three invoice tests are failing. Please fix them.',
      read: 'Look at the failing tests', test: 'Run the invoice tests on build-box', edit: 'Edit src/invoice.js', retest: 'Run the invoice tests again',
      heard: 'Sure, I’ll check euro rounding as well.', euro: 'Check rounding on euro invoices',
      done: 'Fixed. All 18 tests pass.', doneEuro: 'Fixed. All 18 tests pass, and euro invoices round correctly too.',
      noted: 'Noted: billing review on Friday.',
      changelog: 'Update CHANGELOG.md', changelogDone: 'The changelog has a new line under 0.5.0.',
      btw: 'Neither. Credits use the exact time left, down to the millisecond.'
    },
    status: {
      start: 'Running the invoice tests',
      queued: { now: 'Queued · read after this step', 'when-idle': 'Queued · delivered when the job is done', 'no-wake': 'Queued · read next, no extra wake‑up' },
      read: { now: 'Read · checking euro invoices next', idle: 'Read · updating the changelog next', quiet: 'Read · Friday’s review is noted' },
      asked: 'Asked · work goes on', answered: 'Answered · work never stopped',
      removed: 'Taken back · it won’t be read', asleep: 'Waiting · the session was not woken', done: 'Finished'
    }
  },

  background: {
    id: 'background',
    title: 'The build takes an hour. The session takes a nap.',
    lede: 'Packaging takes an hour, so the session waits an hour. When the command ends, its exit code and last lines of output come back together. The package grew by 2.6 MB. Ship it? Answer from your phone.',
    art: {
      session: 'Session', command: 'Command', awake: 'Starts it', asleep: 'Asleep, no model requests', again: 'Carries on',
      doneTitle: 'Background command finished', doneMeta: 'exit code 0 · 1h 1m', tailNote: 'The last 40 lines come with the result',
      tail: ['  ✓ billing      412 tests', '  ✓ invoices      96 tests', '  ! bundle: 11.8 MB (was 9.2 MB)', 'dist/tidepool-0.5.0.tgz'],
      waiting: '1 question to answer', question: 'The package grew by 2.6 MB. Release it anyway?',
      options: [{ label: 'Find out why first', note: 'About half an hour', recommended: true }, { label: 'Release it', note: 'Mention it in the changelog' }],
      recommended: 'Recommended', submit: 'Submit', skip: 'Skip'
    }
  },

  watch: {
    id: 'watch',
    title: '288 CI checks. One wake‑up.',
    lede: 'A timer can run a script and nothing else. Take this day as an example: every five minutes the script looks at CI, and if all is well it exits without calling a model or adding a word to the session. Once, a job never got a machine, and the script reran it. Only a real test failure woke the session, which investigated, fixed it and reported back.',
    ours: 'We watch our own CI this way too.',
    grid: 'A day of checks: 288 of them, five minutes each',
    slider: 'Time of the check',
    legend: { quiet: 'No model requests', rerun: 'No model requests either', wake: 'The session gets to work' },
    totals: ['286 normal exits', '1 script rerun', '1 handed to the agent'],
    jump: 'See {time}',
    states: {
      quiet: { script: 'CI is fine. Exit.', title: 'The session is asleep', body: 'No messages, no model requests.' },
      rerun: { script: 'Run 1840 never got a machine. Rerun started.', title: 'Still asleep', body: 'The script dealt with it. No tokens spent.' },
      wake: { script: 'Run 1842 has a failing test. Session notified.', title: 'The session is up' }
    },
    chat: {
      event: 'CI run 1842 failed: test/proration.test.js',
      worked: 'Worked for 12m · 9 calls',
      reply: 'Found it. A change merged last night hard-coded UTC, so credits that cross midnight come out a day short. I fixed it on a branch and the tests pass. It’s ready for you to review in the morning.'
    },
    link: { label: 'How timers work', href: docs('timers/') }
  },

  review: {
    id: 'review',
    title: 'Written by one model, checked by a rival.',
    lede: 'Child sessions can each use a different model and work on a different machine. Have one model write the change and a model from another provider read it cold. What one misses, the other often catches. The session that handed out the work hears when it’s done.',
    art: {
      writer: 'One model writes', reviewer: 'Another reads', from: 'From', session: 'Review the credit change',
      finding: 'If changedAt is after end, left goes negative and the customer gets charged instead of credited.', fixed: 'Fixed by the writer'
    }
  },

  transfer: {
    id: 'transfer',
    title: 'Move a build without giving the model your SSH keys.',
    lede: 'Once machines are connected to Foxwarm, one command copies a file from one to another. They don’t need SSH access to each other. The model gives the order and gets a receipt. It never reads a 200 MB installer and writes it out again, so the file takes no context and picks up no typos. Rules decide who may copy and between which machines: allow it, refuse it, or ask you first.',
    art: { allow: 'Allowed', ask: 'Asks you', model: 'On the model’s side', command: 'Command', result: 'Receipt' }
  },

  fork: {
    id: 'fork',
    lead: { body: 'Agents work together on one Foxwarm server. They can edit code on one machine and run tests on another.', link: 'See how they connect' },
    title: 'It splits in two, and each half knows which one it is.',
    lede: 'Fork a child session here and it starts with the context as it stands. Parts already turned into summaries can still be looked up in the archive. The trick is that one call returns twice. Here the answer is “you are the parent”, there it is “you are the child”, so each gets on with its own part. Operating systems have forked processes this way for decades.',
    art: {
      ask: 'Invoices and the changelog both need work. Split up.', reply: 'They don’t overlap. I’ll fork a child for one.', call: 'Create child session · fork',
      parent: 'You are the parent', child: 'You are the child', parentNext: 'I’ll take the invoices.', childNext: 'I’ll write the changelog.'
    }
  },

  sandbox: {
    id: 'sandbox',
    title: 'Describe the sandbox. An agent builds it.',
    lede: 'Have an agent with the authority start a temporary container. It mounts only the project folder and holds no keys. The container’s network reaches the test site and nothing else, while tool rules decide who may run commands inside. When the tests are done, it’s gone.',
    art: { network: 'Network: test site only', files: 'Files: /work only', secrets: 'Secrets: none inside', life: 'Gone when done', alt: 'A fox with a pencil draws a plan of a small house. Another fox sleeps inside it.' }
  },

  redo: {
    id: 'redo',
    title: 'Small slips get fixed on the spot.',
    items: [
      { id: 'patch', title: 'Curly or straight, the patch still lands', body: 'Models tend to type curly quotes and long dashes the way a keyboard does. When looking for the place to edit, Foxwarm treats them as the same character. Once found, everything the patch doesn’t change stays exactly as it was.' },
      { id: 'write', title: 'A failed save doesn’t cost the whole file', body: 'If the folder is missing or the file already exists, Foxwarm holds on to the text for a while. If the agent tries again soon, it only has to quote a reference, even with a different path.' },
      { id: 'guard', title: 'Long results shrink where it hurts least', body: 'The exit code, the path and other short fields stay readable. Only the longest text is shortened, and the full version goes to a file. If that still isn’t enough, a brief summary takes its place.' }
    ],
    art: { model: 'Model wrote', file: 'File has', lines: '412 lines', missing: 'No docs/ folder', ticket: 'Reference', second: 'All it sends next time', saved: 'Full text saved' }
  },

  moreTitle: 'Read logs, spot trends, fix memory.',
  more: {
    script: {
      title: 'Forty logs read, one line back.', body: 'The agent can write a short script that loops over tools, filters the results and returns only the conclusion. The output in between stays out of context, and dozens of round trips go away.',
      link: { label: 'See a script in the demo', href: demoLinks.automation },
      logs: '40 logs', answer: '3 of the 40 timed out, all during the 3 a.m. backup.'
    },
    artifacts: {
      title: 'Ask for a chart. Get one you can play with.', body: 'Data comes back as a chart you can filter and smooth, and an algorithm as a small demo you can drag around, right between two paragraphs of the reply.',
      before: 'Checkout time over the last 60 days, in milliseconds:', smooth: 'Smoothing', days: '{n} days', after: 'It got clearly faster after 0.5.0 went out on day 38.', chart: 'Checkout time over 60 days, falling from about 420 to about 300 milliseconds after the release'
    },
    memory: {
      title: 'Open a file to see what it remembers.', body: 'Memory is Markdown in the agent’s folder. If something is wrong, edit it. Routine procedures become Skills, which take up one line until the agent needs the rest.',
      link: { label: 'Tools, Skills and MCP', href: docs('tools-skills-mcp/') },
      heading: 'Tidepool', keep: ['Round invoice lines first, then add', 'Run tests on build-box'], wrong: 'Release on Tuesdays', right: 'Release on Thursdays, after the tax table',
      skills: 'Skills', list: [['release', 'Ship a new version'], ['invoice-check', 'Check the bills'], ['db-restore', 'Restore the database']], steps: ['Stop writes', 'Restore to a new database', 'Compare, then switch']
    }
  },

  close: { title: 'Install it and give it a few weeks.', download: 'Download Foxwarm', docs: 'Read the docs' },
  home: { title: 'What you notice after a few months.', all: 'See all features', questions: ['100,000 messages in, can it still find the exact words?', 'Tests are running. Can I add one more thing?', 'Who watches CI in the middle of the night?'] }
};
