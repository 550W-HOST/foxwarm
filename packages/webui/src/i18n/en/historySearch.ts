// The Search tab and the mobile Search page (SearchView): the box, the scope chips, the message
// result cards and their range rows. Rows and states shared with the palette are in
// `globalSearch`; the messages themselves render through the Chat timeline.
export default {
  'historySearch.title': 'Search',
  'historySearch.submit': 'Search messages',
  'historySearch.clear': 'Clear search',
  'historySearch.scope.agent': 'Agent',
  'historySearch.scope.session': 'Session',
  'historySearch.scope.all': 'All',
  'historySearch.allAgents': 'All agents',
  'historySearch.allSessions': 'All sessions',
  'historySearch.chooseSession': 'Find a session',
  'historySearch.resultCount': { one: '{count} result', other: '{count} results' },
  'historySearch.openAtMessage': 'Open at message',
  'historySearch.keyboardHint': 'You can also press Search on the keyboard.',
  'historySearch.unavailable': 'The original messages are unavailable.',
  'historySearch.cachedExcerpt': 'Cached excerpt: {excerpt}',
  'historySearch.fact': 'Matched memory fact: {text}',
  'historySearch.factKind': 'Matched memory fact ({kind}): {text}',

  'historySearch.hint.checking': 'Checking search availability…',
  'historySearch.hint.temporarilyUnavailable': 'Conversation search is temporarily unavailable. You can still open exact message references such as sessionId=… msg#123.',
  'historySearch.hint.unavailable': 'Conversation search is unavailable. You can still open exact message references such as sessionId=… msg#123.',
  'historySearch.hint.unavailableReason': '{reason} You can still open exact message references such as sessionId=… msg#123.',
  'historySearch.hint.unknown': 'Search availability could not be checked. You can still open exact message references.',

  'historySearch.range.messages': 'Messages',
  'historySearch.range.selected': 'Selected msg#{start}–{end}',
  'historySearch.range.shown': 'shown {start}–{end}',
  'historySearch.range.loadEarlier': 'Load earlier',
  'historySearch.range.loadLater': 'Load later',
  'historySearch.range.continue': 'Continue selected range',
  'historySearch.range.label': '{action}, {range}',

  'historySearch.error.load': 'Unable to load history.',
  'historySearch.error.empty': 'Enter a search or message reference.',
  'historySearch.error.chooseSession': 'Choose a session to open a message reference.',
  'historySearch.error.notFound': 'No archived message found at that reference.',
} as const
