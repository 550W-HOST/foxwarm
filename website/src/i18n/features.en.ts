import { blogPath, demoSession, docsPath } from './home';
import type { FeaturesStrings } from './features.zh';

const docs = (page: string) => docsPath('en', page);

export const featuresEn: FeaturesStrings = {
  meta: {
    title: 'Features — Foxwarm',
    description: 'How a conversation holds up after months of use, how to get a word in while the agent is busy, and who watches CI overnight.'
  },
  title: ['What you notice', 'after a few months.'],
  lede: 'The homepage covers installing Foxwarm and connecting your machines. This page is about living with it: conversations that keep growing, agents that are busy when you think of something, and nights when nobody is watching.',
  toc: {
    label: 'On this page',
    items: [
      { id: 'long-sessions', label: 'Going long' }, { id: 'interrupt', label: 'Hands off' }, { id: 'review', label: 'Teamwork' },
      { id: 'redo', label: 'Less redoing' }, { id: 'more', label: 'More' }
    ]
  },
  speakers: { you: 'You', agent: 'Agent', tool: 'Tool' },

  history: {
    id: 'long-sessions',
    title: 'One conversation, March to December.',
    lede: 'The main session we use to build Foxwarm ran from March to December 2026, about 100,000 messages in one session. The model reads recent messages word for word and older ones as summaries that get broader with age. When it needs the exact words, it follows a summary back into the archive.',
    figure: 'How the summaries grow with the session',
    rule: 'Each level keeps three blocks at most. One more, and the two oldest merge into a single block a level up.',
    rounds: [
      ['Nearly full.', 'Messages pile up. At 85%, compaction begins.'],
      ['Compact and carry on.', 'The older part is summarized in the background while work continues.'],
      ['Room again.', 'The summary moves in and frees a large stretch. The archive below only grows.']
    ],
    phases: { rest: 'Just compacted', grow: 'Messages pile up', write: 'Summary being written, work continues', swap: 'The summary moves in', merge: 'A fourth block on this level, so the two oldest merge', fast: 'Round after round' },
    pending: 'Being summarized', free: 'Unused', line: 'Compact at 85%', zoom: 'Summaries, enlarged',
    contextLabel: 'The model’s context, up to its limit',
    recent: 'Recent',
    archiveLabel: 'The full record in the archive',
    oldest: 'Oldest',
    newest: 'Now',
    legend: { fixed: 'System prompt and tools', live: 'Summaries in context', old: 'Merged, kept in the archive', recent: 'Recent messages', raw: 'Every original message, in the archive' },
    controls: { play: 'Play', pause: 'Pause', step: 'Compact once more', slider: 'Number of compactions', jump: 'Jump to' },
    count: ['', ' compactions, ', ' summary blocks'],
    growth: 'Between 100 and 1,000 compactions the session gets ten times longer. The summaries go from 13 blocks to 22.',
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
      title: 'Our own session today',
      body: 'About 100,000 messages. The older part is 15 summary blocks, around 22,000 tokens, or 8% of the context before a compaction.',
      bars: [['Before compaction, about 267,000 tokens', 267], ['After, about 116,000 tokens', 116]],
      levels: [8, 6, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 1, 1, 1],
      label: '15 summary blocks, oldest to newest: '
    },
    why: [
      { id: 'decay', title: 'Old things come up less often', body: 'Anderson and Schooler (1991) found that the odds of needing a piece of information again fall roughly as a power law of time. Detail is spent the same way.' },
      { id: 'merge', title: 'A cap on each level slows the growth', body: 'Merging the two oldest when a level is full comes from exponential histograms, a streaming algorithm (Datar et al., 2002). Each block ends up covering about a quarter of its own age.' }
    ],
    tested: 'The window and block sizes in the picture are illustrative. Before shipping the rule, we replayed it on the summary structure of 222 real sessions.',
    limits: 'Summaries lose detail. The model has to realize something is missing before it looks in the archive, and you can open the blocks yourself in the Detailed view. Lookup by number or exact text works out of the box. Searching old sessions by meaning needs an embedding service and is off by default.',
    links: [
      { label: 'How we arrived at this rule', href: blogPath('en', 'context-timeline') },
      { label: 'See a compacted session in the demo', href: demoSession('tidepool/support') }
    ]
  },

  keep: {
    id: 'keep-going',
    title: 'Five small habits that keep it going.',
    items: [
      { id: 'append', title: 'What’s been said isn’t processed twice', body: 'Each request picks up where the last one ended and leaves everything before it untouched, so the provider can reuse work it has already done. Compaction rewrites part of that, and the next requests build on the new version.' },
      { id: 'async', title: 'It works while it compacts', body: 'The summary is written in the background and the session carries on. Once ready, it moves in between two steps. Whatever arrived in the meantime stays as it was, and nothing is lost.', limits: 'On by default. You can turn it off per model, and the session then waits for compaction. It also waits if the context passes the model’s limit before the summary is ready.' },
      { id: 'images', title: 'Old screenshots leave in batches', body: 'As images near the limit, a whole batch of old ones goes at once and frees plenty of room. Dropping one for every new arrival would change the earlier content each time and spoil the cache each time. A label stays behind, so an image can be opened again.', limits: 'For OpenAI-style APIs. Anthropic’s API is handled differently.' },
      { id: 'trim', title: 'Ten thousand log lines, trimmed after reading', body: 'When context runs low, old tool output is cut first. The beginning, the end and a reference to the original stay. No model is involved, and the cut only happens if it frees enough room. Otherwise Foxwarm goes straight to a summary.' },
      { id: 'switch', title: 'Change models halfway and keep the conversation', body: 'The new model gets the messages and tool results. It can’t use another model’s private reasoning, so that is left out when sending. The record keeps it, ready for when you switch back.' }
    ],
    art: {
      working: 'Session', writing: 'Summary', merged: 'Moves in', reused: 'Reused', added: 'New', after: 'After compaction', oneByOne: 'One in, one out', batch: 'A batch at a time', misses: 'Cache misses: {n}',
      cut: '9,640 lines left out', recall: 'Original: msg#482', record: 'Full record', sent: 'Sent to the new model', talk: 'Message', thinking: 'Reasoning', result: 'Tool result'
    }
  },

  interrupt: {
    id: 'interrupt',
    title: 'Get a word in while it works.',
    lede: 'Say it when you think of it. Your message waits in line until the current step is done, and then the agent carries on with it in mind. The command that’s running isn’t interrupted. If it can wait, have it delivered when the work is done, or leave it for later without waking the session. Until the agent has read a message, you can take it back.',
    points: 'This session is busy fixing tests. Send it something:',
    sends: [
      { id: 'now', text: 'Check the rounding on euro invoices too.', how: 'Send', note: 'Read after this step' },
      { id: 'idle', text: 'When it all works, update the changelog.', how: 'Send when idle', note: 'Held until the job is finished' },
      { id: 'quiet', text: 'Note: the client reviews billing on Friday.', how: 'Send without waking', note: 'If it’s idle, it reads this next time it wakes' },
      { id: 'btw', text: '/btw are credits by the day or by the hour?', how: 'Ask on the side', note: 'Answered separately while work goes on' }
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
      noted: 'Noted: the client reviews billing on Friday.',
      changelog: 'Update CHANGELOG.md', changelogDone: 'The changelog has a new line under 0.5.0.',
      btw: 'Neither. Credits use the exact time left, down to the millisecond.'
    },
    announce: { queued: 'Message queued', read: 'The session has read your message', removed: 'Message removed from the queue', done: 'The session has finished', asleep: 'The message is waiting. The session was not woken', btw: 'Your side question has an answer' },
    example: 'A working sketch: the interface is redrawn from the Foxwarm WebUI, the project is made up.',
    limits: 'You can take back or reschedule messages you sent from the WebUI. /btw answers questions and doesn’t use tools.'
  },

  background: {
    id: 'background',
    title: 'The build takes an hour. The session takes a nap.',
    lede: 'Long commands move to the background and the session stops to wait, with no model checking on progress. When the command ends, the result arrives with its last few dozen lines of output, so the session can usually carry on without opening the log. Restart Foxwarm and the conversation is still there, along with whatever it was waiting for. If it needs a decision, it stops and asks. Answer from your phone, or reply in a connected chat app.',
    limits: 'Shutting down the machine still ends its commands. Approve actions in the WebUI or with a button in QQ. An action still waiting for approval has to be requested again after Foxwarm restarts.',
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
    title: 'CI checked all night. The model woke up once.',
    lede: 'A timer can run a script and nothing else. Every five minutes it looks at CI. If all is well it exits without calling a model or adding a word to the session. If a job never got a machine, the script reruns it. Only a real test failure wakes the session, which investigates, fixes and reports back.',
    ours: 'This is how we watch our own CI.',
    grid: 'A day of checks: 288 of them, five minutes each',
    slider: 'Time of the check',
    legend: { quiet: 'Script looks and exits', rerun: 'Handled by the script', wake: 'The only time a model runs' },
    totals: ['286 all clear', '1 automatic rerun', '1 wake‑up'],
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
    example: 'Illustrative data. Tidepool is a fictional project.',
    limits: 'Services that can push events, such as GitHub, can also wake a session directly through a webhook.',
    link: { label: 'Timers', href: docs('timers/') }
  },

  review: {
    id: 'review',
    title: 'Written by one model, checked by a rival.',
    lede: 'Child sessions can each use a different model and work on a different machine. Have one model write the change and a model from another provider read it cold. What one misses, the other often catches. The session that handed out the work hears when it’s done, and build files move between machines without passing through the conversation.',
    limits: 'Needs models from two providers.',
    art: {
      writer: 'One model writes', reviewer: 'Another reads', from: 'From', session: 'Review the credit change',
      finding: 'If changedAt is after end, left goes negative and the customer gets charged instead of credited.', fixed: 'Fixed by the writer',
      file: 'tidepool-0.5.0.zip', moved: 'Outside the conversation'
    }
  },

  fork: {
    id: 'fork',
    title: 'It splits in two, and each half knows which one it is.',
    lede: 'A session can fork a child from where it stands. The child has the whole conversation so far, so nobody explains the background again. The trick is that one call returns twice. Here the answer is “you are the parent”, there it is “you are the child”, so each gets on with its own part. Operating systems have forked processes this way for decades.',
    limits: 'A fork starts from the session’s current position. After that, each side keeps its own conversation.',
    art: {
      ask: 'Invoices and the changelog both need work. Split up.', reply: 'They don’t overlap. I’ll fork a child for one.', call: 'Create child session · fork',
      parent: 'You are the parent', child: 'You are the child', parentNext: 'I’ll take the invoices.', childNext: 'I’ll write the changelog.'
    }
  },

  sandbox: {
    id: 'sandbox',
    title: 'Describe the sandbox. An agent builds it.',
    lede: 'One job should touch a single folder. Another needs the network but no credentials, and a third should vanish when it’s done. Say what you want, and an agent with more authority can build a fitting place for the one doing the work. Foxwarm supplies the parts: nodes to connect machines, providers that create environments on demand, and rules that limit tools.',
    limits: 'Foxwarm doesn’t ship a ready-made sandbox. An administrator has to authorize each provider. How strong the isolation is depends on the environment that gets built. Rules alone don’t isolate anything.',
    art: { network: 'Network: test site only', files: 'Files: /work only', secrets: 'Secrets: none inside', life: 'Gone when done', alt: 'A fox with a pencil draws a plan of a small house. Another fox sleeps inside it.' }
  },

  redo: {
    id: 'redo',
    title: 'Small slips get fixed on the spot.',
    items: [
      { id: 'patch', title: 'Curly or straight, the patch still lands', body: 'Models tend to type curly quotes and long dashes the way a keyboard does. When looking for the place to edit, Foxwarm treats them as the same character. Once found, everything the patch doesn’t change stays exactly as it was.' },
      { id: 'write', title: 'A failed save doesn’t cost the whole file', body: 'If the folder is missing or the file already exists, Foxwarm holds on to the text. The next attempt only has to quote a reference, even with a different path.', limits: 'Kept for a short while, and only for the same session.' },
      { id: 'guard', title: 'Long results shrink where it hurts least', body: 'The exit code, the path and other short fields stay readable. Only the longest text is shortened, and the full version goes to a file. If that still isn’t enough, a brief summary takes its place.' }
    ],
    art: { model: 'Model wrote', file: 'File has', lines: '412 lines', missing: 'No docs/ folder', ticket: 'Reference', second: 'All it sends next time', saved: 'Full text saved' }
  },

  moreTitle: 'A few more things that grow on you.',
  more: {
    script: {
      title: 'Forty logs read, one line back.', body: 'The agent can write a short script that loops over tools, filters the results and returns only the conclusion. The output in between stays out of context, and dozens of round trips go away.',
      logs: '40 logs', answer: '3 of the 40 timed out, all during the 3 a.m. backup.'
    },
    artifacts: {
      title: 'Ask for a chart. Get one you can play with.', body: 'Data comes back as a chart you can filter and smooth, and an algorithm as a small demo you can drag around, right between two paragraphs of the reply.',
      before: 'Checkout time over the last 60 days, in milliseconds:', smooth: 'Smoothing', days: '{n} days', after: 'It got clearly faster after 0.5.0 went out on day 38.', chart: 'Checkout time over 60 days, falling from about 420 to about 300 milliseconds after the release', limits: 'Illustrative data.'
    },
    memory: {
      title: 'Open a file to see what it remembers.', body: 'Memory is Markdown in the agent’s folder. If something is wrong, edit it. Routine procedures become Skills, which take up one line until the agent needs the rest.',
      heading: 'Tidepool', keep: ['Round invoice lines first, then add', 'Run tests on build-box'], wrong: 'Release on Tuesdays', right: 'Release on Thursdays, after the tax table',
      skills: 'Skills', list: [['release', 'Ship a new version'], ['invoice-check', 'Check the bills'], ['db-restore', 'Restore the database']], steps: ['Stop writes', 'Restore to a new database', 'Compare, then switch']
    }
  },

  close: { title: 'Install it and give it a few weeks.', download: 'Download Foxwarm', docs: 'Read the docs' },
  home: { title: 'What you notice after a few months.', all: 'See all features', items: ['long-sessions', 'interrupt', 'watch'] }
};
