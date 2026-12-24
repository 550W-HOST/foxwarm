import type en from '../en/sessionRow'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'sessionRow.status': '状态：{status}',
  'sessionRow.archived': '已归档的会话',
  'sessionRow.archivedTag': '[已归档]',
  'sessionRow.newResult': '有新结果',
  'sessionRow.activeDescendants': '有运行中的下级会话',
  'sessionRow.activeDescendantCount': '{count} 个下级会话正在运行',
  'sessionRow.hideChildren': '隐藏子会话',
  'sessionRow.showChildren': '显示 {count} 个子会话',
  'sessionRow.model': '模型：{model}',
  'sessionRow.cwd': '工作目录：{cwd}',
  'sessionRow.cost': '预估费用：{cost}',
  'sessionRow.sessionId': '会话 ID：{id}',
  'sessionRow.queued': '排队 {count} 条',
  'sessionRow.runningCommands': '{count} 个命令正在运行',
  'sessionRow.question.waiting': '等待你的回答',
  'sessionRow.question.open': '有 {count} 个待回答的问题',
  'sessionRow.question.approvals': '{count} 个工具调用等待审批',
}

export default zh
