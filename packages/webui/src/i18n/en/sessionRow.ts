// Session row content (Normal and Detailed), the collapsed rail's tiles and the question labels
// shared with Chat.
export default {
  'sessionRow.status': 'Status: {status}',
  'sessionRow.archived': 'Archived session',
  'sessionRow.archivedTag': '[Archived]',
  'sessionRow.unread': 'Unread idle completion',
  'sessionRow.activeDescendants': 'Active descendant sessions',
  'sessionRow.activeDescendantCount': { one: '{count} active descendant session', other: '{count} active descendant sessions' },
  'sessionRow.hideChildren': 'Hide children',
  'sessionRow.showChildren': { one: 'Show {count} child', other: 'Show {count} children' },
  'sessionRow.model': 'Model: {model}',
  'sessionRow.cwd': 'Working directory: {cwd}',
  'sessionRow.cost': 'Estimated cost: {cost}',
  'sessionRow.sessionId': 'Session ID: {id}',
  'sessionRow.queued': '{count} queued',
  'sessionRow.runningCommands': { one: '{count} running command', other: '{count} running commands' },
  'sessionRow.question.waiting': 'Waiting for your answer',
  'sessionRow.question.open': { one: 'Has an open question', other: 'Has {count} open questions' },
  'sessionRow.question.approvals': { one: 'Tool call waiting for approval', other: '{count} tool calls waiting for approval' },
} as const
