// Global search: the sidebar search field, the rail entry, the quick search palette (also in
// Simple mode) and the shared parts of the Search tab and the mobile Search page.
export default {
  'globalSearch.field': 'Search',
  'globalSearch.placeholder': 'Search sessions and messages',
  'globalSearch.placeholderPages': 'Search sessions, messages and pages',
  'globalSearch.close': 'Close search',

  'globalSearch.group.goTo': 'Go to',
  'globalSearch.group.recent': 'Recent',
  'globalSearch.group.recentSearches': 'Recent searches',
  'globalSearch.group.sessions': 'Sessions',
  'globalSearch.group.messages': 'Messages',
  'globalSearch.group.topics': 'Topics',
  'globalSearch.group.conversations': 'Conversations',
  'globalSearch.group.pages': 'Pages',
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

  'globalSearch.reference': '{reference} in {session}',
  'globalSearch.referenceChecking': 'Looking for {reference}…',
  'globalSearch.referenceMissing': 'No message at that reference.',
  'globalSearch.referenceMissingBlock': 'No CTX-BLOCK at that reference.',
  'globalSearch.referenceMissingTask': 'No task with that ID.',
  'globalSearch.task': 'Task',
  'globalSearch.referenceNoSession': 'No session {session}.',
  'globalSearch.referenceNeedsSession': 'Open a session first, or paste the reference with its session, such as {example}.',

  'globalSearch.emptyHint': 'Type to find a session or page, press {keys} to search messages, or paste a reference such as {example}.',
  'globalSearch.emptyHintNoMessages': 'Type to find a session or page, or paste a reference such as {example}.',

  // Pages: the Management center's sections and settings, and the workbench pages.
  'globalSearch.page.code': 'Code',
  'globalSearch.page.path': '{parent} › {page}',
  'globalSearch.keywords.search': 'find history messages',
  'globalSearch.keywords.code': 'editor vscode files folder',

  'globalSearch.footer.move': 'Move',
  'globalSearch.footer.open': 'Open',
  'globalSearch.footer.goToMessage': 'Go to message',
  'globalSearch.footer.searchMessages': 'Search messages',
  'globalSearch.footer.close': 'Close',

  'globalSearch.simple.placeholder': 'Search topics, conversations and settings',
  'globalSearch.simple.searchConversations': 'Search conversations for “{query}”',
  'globalSearch.simple.inTopic': 'in {topic}',
  'globalSearch.simple.noTopics': 'No matching topics',
  'globalSearch.simple.emptyHint': 'Type to find a topic or setting, or search your conversations.',
  'globalSearch.simple.messageGone': 'That message is no longer in the conversation.',
} as const
