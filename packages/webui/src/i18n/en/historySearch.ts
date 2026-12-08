// Search (HistorySearchView): the history search form, result headers and range rows. The
// messages themselves render through the Chat timeline.
export default {
  'historySearch.title': 'Search history',
  'historySearch.mobileTitle': 'Search',
  'historySearch.queryLabel': 'Search or message reference',
  'historySearch.queryPlaceholder': 'Search conversations or paste sessionId=… msg#123',
  'historySearch.submit': 'Search',
  'historySearch.agent': 'Agent (optional)',
  'historySearch.allAgents': 'All agents',
  'historySearch.session': 'Session (optional)',
  'historySearch.allSessions': 'All sessions',
  'historySearch.searching': 'Searching…',
  'historySearch.noResults': 'No history found.',
  'historySearch.unavailable': 'The original messages are unavailable.',
  'historySearch.cachedExcerpt': 'Cached excerpt: {excerpt}',
  'historySearch.fact': 'Matched memory fact: {text}',
  'historySearch.factKind': 'Matched memory fact ({kind}): {text}',

  'historySearch.hint.checking': 'Checking search availability…',
  'historySearch.hint.platform': 'The platform provides semantic search.',
  'historySearch.hint.platformUnavailable': 'Platform search is temporarily unavailable. You can still open exact message references.',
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
