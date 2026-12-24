import type en from '../en/logs'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'logs.older': '较早',
  'logs.newer': '较新',
  'logs.latest': '最新 · 实时',
  'logs.time': '日志日期和时间',
  'logs.jump': '跳转',
  'logs.jumpHint': '大致定位。只记了时间、没记日期的旧日志无法按日期定位。',
  'logs.lineCount': '显示 {count} 行',
  'logs.located': '已定位到 {time} 附近（大致）',
  'logs.noFile': '还没有日志文件。',
  'logs.emptyFile': '日志文件是空的。',
  'logs.error.positionChanged': '实时日志的位置变了。请回到最新日志。',
  'logs.error.follow': '无法跟随日志。',
  'logs.error.followReturn': '无法跟随日志。请回到最新日志。',
  'logs.error.invalidTime': '请选择有效的日期和时间。',
  'logs.error.read': '无法读取日志。',
}

export default zh
