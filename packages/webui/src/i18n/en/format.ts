// Words used by the formatting helpers in `../format.ts` and by shared value formatters.
export default {
  'format.relative.now': 'Now',
  'format.relative.minutes': '{count}m ago',
  'format.relative.hours': '{count}h ago',
  'format.relative.days': '{count}d ago',
  'format.age.now': 'now',
  'format.age.minutes': '{count}m',
  'format.age.hours': '{count}h',
  'format.age.days': '{count}d',
  'format.duration.hoursMinutes': '{hours}h {minutes}m',
  'format.duration.minutesSeconds': '{minutes}m {seconds}s',
  'format.duration.seconds': '{seconds}s',
  'format.duration.hours': '{hours}h',
  'format.duration.minutes': '{minutes}m',
  'format.duration.milliseconds': '{milliseconds}ms',
  // A duration in a phrase, with the exact milliseconds.
  'format.duration.detailed': '{duration} ({milliseconds}ms)',
  'format.usd': '{amount} USD',
} as const
