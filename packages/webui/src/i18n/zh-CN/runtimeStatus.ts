import type en from '../en/runtimeStatus'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'runtimeStatus.idle': '空闲',
  'runtimeStatus.running': '运行中…',
  'runtimeStatus.requesting': '正在请求模型…',
  'runtimeStatus.failed': '请求失败',
  'runtimeStatus.stopping': '正在停止…',
  'runtimeStatus.retryIn': '{seconds} 秒后重试',
  'runtimeStatus.retrying': '正在重试',
  'runtimeStatus.compacting': '正在压缩上下文…',
  'runtimeStatus.compactingRetry': '正在压缩上下文 · {retry}',
  'runtimeStatus.compactionApplying': '正在应用压缩后的上下文…',
  'runtimeStatus.compactionWaiting': '等待应用压缩…',
  'runtimeStatus.compactingBackground': '正在后台压缩…',
  'runtimeStatus.tool.executing': '正在执行工具…',
  'runtimeStatus.tool.executingName': '正在执行 {name}',
  'runtimeStatus.tool.script': '正在运行脚本',
  'runtimeStatus.tool.listNodes': '正在列出节点',
  'runtimeStatus.tool.selectNode': '正在选择节点',
  'runtimeStatus.tool.read': '正在读取 {target}',
  'runtimeStatus.tool.readFile': '正在读取文件',
  'runtimeStatus.tool.approval': '等待审批 · {name}',
  'runtimeStatus.wait.generic': '等待中',
  'runtimeStatus.wait.sessions': '等待 {count} 个会话',
  'runtimeStatus.wait.sessionsUnknownCount': '等待会话',
  'runtimeStatus.wait.sessionReply': '等待会话回复',
  'runtimeStatus.wait.commands': '等待 {count} 个命令',
  'runtimeStatus.wait.command': '等待命令',
  'runtimeStatus.wait.input': '等待输入',
  'runtimeStatus.wait.wake': '等待唤醒',
}

export default zh
