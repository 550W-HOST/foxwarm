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
  speakers: { you: 'You', agent: 'Agent', tool: 'Tool' },

  history: {
    id: 'long-sessions',
    title: 'One conversation, March to December.',
    lede: 'The main session we use to build Foxwarm ran from March to December 2026, about 100,000 messages in one session. The model reads recent messages word for word and older ones as summaries that get broader with age. When it needs the exact words, it follows a summary back into the archive.',
    figure: 'How the summaries grow with the session',
    rule: 'When context runs low, Foxwarm writes the older messages up as a summary block. Each level keeps three blocks at most. One more, and the two oldest merge into a single block a level up.',
    contextLabel: 'What the model sees now',
    recent: 'Recent',
    archiveLabel: 'The full record in the archive',
    oldest: 'Oldest',
    newest: 'Now',
    legend: { live: 'In context', old: 'Merged, kept in the archive', raw: 'Every original message' },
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
      body: 'About 100,000 messages, held in context as 15 summary blocks plus the recent messages.',
      levels: [8, 6, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 1, 1, 1],
      label: '15 summary blocks, oldest to newest: '
    },
    why: [
      { id: 'decay', title: 'Old things come up less often', body: 'Anderson and Schooler (1991) found that the odds of needing a piece of information again fall roughly as a power law of time. Detail is spent the same way.' },
      { id: 'merge', title: 'A cap on each level slows the growth', body: 'Merging the two oldest when a level is full comes from exponential histograms, a streaming algorithm (Datar et al., 2002). Each block ends up covering about a quarter of its own age.' }
    ],
    tested: 'Before shipping the rule, we replayed it on the summary structure of 222 real sessions.',
    limits: 'Summaries lose detail. The model has to realize something is missing before it looks in the archive, and you can open the blocks yourself in the Detailed view. Lookup by number or exact text works out of the box. Searching old sessions by meaning needs an embedding service and is off by default.',
    links: [
      { label: 'How we arrived at this rule', href: blogPath('en', 'context-timeline') },
      { label: 'See a compacted session in the demo', href: demoSession('tidepool/support') }
    ]
  },

  interrupt: {
    id: 'interrupt',
    title: 'Get a word in while it works.',
    lede: 'Say it when you think of it. Your message waits in line until the current step is done, and then the agent carries on with it in mind. The command that’s running isn’t interrupted. Until the agent has read a message, you can take it back.',
    points: 'This session is busy fixing tests. Send it something:',
    sends: [
      { id: 'now', text: 'Check the rounding on euro invoices too.', how: 'Send', note: 'Read after this step' },
      { id: 'idle', text: 'When it all works, update the changelog.', how: 'Send when idle', note: 'Held until the job is finished' },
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
      changelog: 'Update CHANGELOG.md', changelogDone: 'The changelog has a new line under 0.5.0.',
      btw: 'Neither. Credits use the exact time left, down to the millisecond.'
    },
    announce: { queued: 'Message queued', read: 'The session has read your message', removed: 'Message removed from the queue', done: 'The session has finished', btw: 'Your side question has an answer' },
    example: 'A working sketch: the interface is redrawn from the Foxwarm WebUI, the project is made up.',
    limits: 'You can take back or reschedule messages you sent from the WebUI. /btw answers questions and doesn’t use tools.'
  },

  background: {
    id: 'background',
    title: 'The build takes an hour. The session takes a nap.',
    lede: 'Long commands move to the background and the session stops to wait, with no model checking on progress. When the command ends, the session wakes up and carries on. Restart Foxwarm and the conversation is still there, along with whatever it was waiting for. If it needs a decision, it stops and asks. Answer from your phone, or reply in a connected chat app.',
    limits: 'Shutting down the machine still ends its commands. Approve actions in the WebUI or with a button in QQ. An action still waiting for approval has to be requested again after Foxwarm restarts.',
    sketch: 'A timeline of a session awake, asleep and woken again, with an hour-long command running underneath and a question card on a phone.'
  },

  watch: {
    id: 'watch',
    title: 'CI checked all night. The model woke up once.',
    lede: 'A timer can run a script and nothing else. Every five minutes it looks at CI. If all is well it exits without calling a model or adding a word to the session. If a job never got a machine, the script reruns it. Only a real test failure wakes the session, which investigates, fixes and reports back.',
    ours: 'This is how we watch our own CI.',
    grid: 'A day of checks: 288 of them, five minutes each',
    slider: 'Time of the check',
    legend: { quiet: 'Script looks and exits', rerun: 'Handled by the script', wake: 'Wakes the session' },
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
    sketch: 'A change passes between two desks: one model writes, the other circles a line. Below, a package travels between two machines.'
  },

  moreTitle: 'A few more things that grow on you.',
  more: [
    { id: 'script', title: 'Forty logs read, one line back.', body: 'The agent can write a short script that loops over tools, filters the results and returns only the conclusion. The output in between stays out of context, and dozens of round trips go away.', sketch: 'Forty thin lines run into a script and one line of text comes out.' },
    { id: 'channels', title: 'Start at your desk, carry on in Telegram.', body: 'Attach a chat app to an existing session, and the browser, Telegram and WeChat all share one conversation. Mention the bot in a QQ group and it also sees the last few messages, so it knows what everyone is talking about.', limits: 'Channels need setting up first. Reading earlier group messages is specific to QQ for now.', sketch: 'One conversation, half in a desktop window and half on a phone, with the bubbles lined up.' },
    { id: 'artifacts', title: 'Ask for a chart. Get one you can play with.', body: 'Data comes back as a chart you can filter and smooth, and an algorithm as a small demo you can drag around, right between two paragraphs of the reply.', sketch: 'A line chart inside a reply, with a finger on the smoothing slider.' },
    { id: 'previews', title: 'It runs on that machine’s localhost. You open it in your browser.', body: 'When the agent starts a development server on a build machine, you open the page with one click. The machine exposes no ports, and only people signed in to your Foxwarm with full access can see it.', limits: 'Needs a separate domain and certificate for previews.', sketch: 'A small lit window on a machine, with a line leading to the full page in your browser.' },
    { id: 'memory', title: 'Open a file to see what it remembers.', body: 'Memory is Markdown in the agent’s folder. If something is wrong, edit it. Routine procedures become Skills, which take up one line until the agent needs the rest.', sketch: 'An open Markdown page with one line crossed out and rewritten, beside a row of closed booklets with one open.' },
    { id: 'waterfall', title: 'See where the hour went.', body: 'The waterfall puts every model request and tool call on one time axis, with child sessions underneath, and adds up time, tokens and estimated cost.', sketch: 'A close-up of the real waterfall, with time and cost beside the longest bar.' }
  ],
  sketchLabel: 'Sketch',

  close: { title: 'Install it and give it a few weeks.', download: 'Download Foxwarm', docs: 'Read the docs' },
  home: { title: 'What you notice after a few months.', all: 'See all features', items: ['long-sessions', 'interrupt', 'watch'] }
};
