import type en from '../en/format'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'format.relative.now': '刚刚',
  'format.relative.minutes': '{count} 分钟前',
  'format.relative.hours': '{count} 小时前',
  'format.relative.days': '{count} 天前',
  'format.age.now': '刚刚',
  'format.age.minutes': '{count} 分钟',
  'format.age.hours': '{count} 小时',
  'format.age.days': '{count} 天',
  'format.duration.hoursMinutes': '{hours} 小时 {minutes} 分',
  'format.duration.minutesSeconds': '{minutes} 分 {seconds} 秒',
  'format.duration.seconds': '{seconds} 秒',
  'format.duration.hours': '{hours} 小时',
  'format.duration.minutes': '{minutes} 分钟',
  'format.duration.milliseconds': '{milliseconds} 毫秒',
  'format.duration.detailed': '{duration}（{milliseconds} 毫秒）',
  'format.usd': '{amount} USD',
}

export default zh
