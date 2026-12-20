// Management › Logs: the toolbar, positions and states of the Main server log view.
export default {
  'logs.older': 'Older',
  'logs.newer': 'Newer',
  'logs.latest': 'Latest · Live',
  'logs.time': 'Log date and time',
  'logs.jump': 'Jump',
  'logs.jumpHint': 'Approximate lookup. Older time-only logs cannot be located by date.',
  'logs.lineCount': {
    one: '{count} line shown',
    other: '{count} lines shown',
  },
  'logs.located': 'Located near {time} (approximate)',
  'logs.noFile': 'No log file yet.',
  'logs.emptyFile': 'The log file is empty.',
  'logs.error.positionChanged': 'The live log position changed. Return to latest logs.',
  'logs.error.follow': 'Unable to follow logs.',
  'logs.error.followReturn': 'Unable to follow logs. Return to latest logs.',
  'logs.error.invalidTime': 'Choose a valid date and time.',
  'logs.error.read': 'Unable to read logs.',
} as const
