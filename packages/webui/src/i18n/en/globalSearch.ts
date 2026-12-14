// Global search: the sidebar search field, the rail entry and the quick search palette.
export default {
  'globalSearch.field': 'Search',
  'globalSearch.fieldTitle': 'Search ({shortcut})',
  'globalSearch.placeholder': 'Search sessions and messages',
  'globalSearch.close': 'Close search',

  'globalSearch.group.goTo': 'Go to',
  'globalSearch.group.recent': 'Recent',
  'globalSearch.group.recentSearches': 'Recent searches',
  'globalSearch.group.sessions': 'Sessions',
  'globalSearch.group.messages': 'Messages',
  'globalSearch.matchCount': { one: '{count} match', other: '{count} matches' },

  'globalSearch.noSessions': 'No matching sessions',
  'globalSearch.sessionsFailed': 'Sessions could not be searched: {error}',
  'globalSearch.showMoreSessions': { one: 'Show {count} more session', other: 'Show {count} more sessions' },
  'globalSearch.currentSession': 'Current session',
  'globalSearch.archived': 'Archived',
  'globalSearch.inParent': 'in {parent}',

  'globalSearch.searchMessages': 'Search messages for “{query}”',
  'globalSearch.searchInSession': 'Search “{query}” in {session}',
  'globalSearch.searching': 'Searching messages…',
  'globalSearch.noMessages': 'No messages found.',
  'globalSearch.messagesFailed': 'Message search failed: {error}',
  'globalSearch.retry': 'Try again',
  'globalSearch.showAllResults': 'Show all results in Search',
  'globalSearch.unavailable.off': 'Message search isn’t available on this server.',
  'globalSearch.unavailable.starting': 'Message search is getting ready.',
  'globalSearch.unavailable.down': 'Message search is temporarily unavailable.',
  'globalSearch.you': 'You: {text}',
  'globalSearch.unavailableHit': 'The original messages are unavailable.',

  'globalSearch.reference': 'msg#{range} in {session}',
  'globalSearch.referenceChecking': 'Looking for msg#{range}…',
  'globalSearch.referenceMissing': 'No message at that reference.',
  'globalSearch.referenceNoSession': 'No session {session}.',
  'globalSearch.referenceNeedsSession': 'Open a session first, or paste the reference with its session, such as {example}.',

  'globalSearch.emptyHint': 'Type to find a session, press {keys} to search messages, or paste a reference such as {example}.',

  'globalSearch.footer.move': 'Move',
  'globalSearch.footer.open': 'Open',
  'globalSearch.footer.goToMessage': 'Go to message',
  'globalSearch.footer.searchMessages': 'Search messages',
  'globalSearch.footer.close': 'Close',
} as const
