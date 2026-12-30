import type { StoriesStrings } from './stories.zh';

// `ui` repeats the WebUI's own English wording (packages/webui/src/i18n/en).
export const storiesEn: StoriesStrings = {
  title: 'Hand it off. Step away. Find it again.',
  more: { body: 'After a few months, people also ask:', all: 'See all features' },
  play: 'Play',
  pause: 'Pause',
  note: 'Illustrated interface. Tidepool is a fictional project.',
  demo: 'See a session like this in the demo',
  ui: {
    sidebar: ['Manage', 'Proposals', 'Nodes'], search: 'Search', pinned: 'Pinned',
    session: 'session', placeholder: 'Message this session · Ctrl+Enter to send', answerPlaceholder: 'Type your answer', effort: 'High',
    to: 'To', from: 'From', answered: 'Answered the question', requesting: 'Requesting model…',
    questionWaiting: 'Waiting for your answer', answerBelow: 'Answer below', waiting: 'Waiting for your answer', openQuestion: 'Open question',
    forYou: 'Question for you', outcome: 'Answered', skip: 'Skip', submit: 'Submit', tokens: 'tokens', waitingReply: 'Waiting for a session reply',
    running: (tool, node) => `Executing ${tool}${node ? ` · ${node}` : ''}`
  },
  handOff: {
    tab: 'Hand work to another machine',
    body: 'A child session runs the commands on your build machine. Open it whenever you like. It reports back when it’s done.',
    description: 'Animation: in the session “Ship the proration fix”, you send “Credits are half a day too high. Fix it on build-box and tell me when all tests pass.” A child session on build-box appears in the sidebar. The cursor opens it, a command is running on build-box, and it sends a report. Back in the first session, the result has arrived: all 6 tests pass.',
    session: 'Ship the proration fix', child: 'prorate() rounding fix',
    others: ['Billing support', 'Set up the CI runner', 'Prepare v0.5.0'],
    where: ['On build-box'],
    ask: 'Credits are half a day too high. Fix it on build-box and tell me when all tests pass.',
    started: 'Worked for 3s · 1 call · 1 child session · 1 sent',
    brief: 'Fix the rounding in prorate() on build-box so it uses the exact time left. Report when all tests pass. Don’t commit yet.',
    worked: 'Worked for 13s · 4 calls · 1 sent',
    report: 'Fixed. Only src/proration.js changed. All 6 tests pass, nothing committed.',
    finished: 'Worked for 2s',
    reply: 'Credits now use the exact time left. All 6 tests pass on build-box. The change isn’t committed, so you can look first.'
  },
  away: {
    tab: 'Step away and answer by phone',
    body: 'Connect a session to Telegram or another chat, and questions that need you arrive there. Reply with a number and work goes on.',
    description: 'Animation: a session is writing the 0.5.0 changelog while you’re out. It reaches a decision that’s yours and waits. The same question arrives in Telegram on your phone. You reply “1”, the session records the answer, finishes the changelog and sends the result to your phone.',
    session: '0.5.0 changelog',
    where: ['You’re out', 'Back to work'], phone: 'Telegram',
    ask: 'Write the 0.5.0 changelog. Ask me when you’re not sure.',
    checking: 'Worked for 48s · 6 calls',
    question: 'Should the changelog mention the credit fix?',
    options: [['Yes, as a bug fix', 'Customers will see different invoices'], ['No', 'Treat it as internal']],
    chat: 'Tidepool', bot: 'bot', typing: 'typing…', chatPlaceholder: 'Message',
    answer: '1',
    finished: 'Worked for 21s · 3 calls',
    reply: 'The changelog is ready. The credit fix is listed under bug fixes.'
  },
  recall: {
    tab: 'Find a decision weeks later',
    body: 'However long the session gets, old messages stay in the archive. Ask, and the agent looks. Click the number to land on the original words.',
    description: 'Animation: on November 3, in the session “Billing support”, you decide that credits use the exact time left. Three weeks later you ask how that was decided. The agent searches the history, quotes you and gives the message number. The cursor clicks the number and the session scrolls back to that message and highlights it.',
    session: 'Billing support',
    others: ['Ship the proration fix', 'Set up the CI runner', 'Prepare v0.5.0'],
    where: ['November 3', 'Three weeks later', 'Back to November 3'],
    then: 'Nov 3, 14:20', now: 'Nov 24, 09:12',
    decision: 'Ticket 4823: they switched plans at noon and got half a day too much. From now on, use the exact time left. No whole days.',
    decided: ['Worked for 6s · 2 calls', 'Got it, no more whole days. This credit should be $14.50, not $15.'],
    between: [
      ['Nov 9, 10:05', 'Ticket 4837: is the tax on this invoice off by a cent?', 'Worked for 9s · 3 calls', 'Each line is rounded first. The total is right.'],
      ['Nov 17, 16:40', 'How many tickets are still open this week?', 'Worked for 4s · 1 call', 'Two. Both are waiting for an invoice number.']
    ],
    ask: 'How did we decide to calculate credits? I need the exact words.',
    searched: 'Worked for 5s · 1 call',
    reply: ['You decided on November 3: “use the exact time left. No whole days.” See ', 'msg#15', '.']
  }
};
