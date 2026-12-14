import type en from '../en/globalSearch'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'globalSearch.field': '搜索',
  'globalSearch.fieldTitle': '搜索（{shortcut}）',
  'globalSearch.placeholder': '搜索会话和消息',
  'globalSearch.close': '关闭搜索',

  'globalSearch.group.goTo': '转到',
  'globalSearch.group.recent': '最近',
  'globalSearch.group.recentSearches': '最近搜索',
  'globalSearch.group.sessions': '会话',
  'globalSearch.group.messages': '消息',
  'globalSearch.matchCount': '{count} 个匹配',

  'globalSearch.noSessions': '没有匹配的会话',
  'globalSearch.sessionsFailed': '无法搜索会话：{error}',
  'globalSearch.showMoreSessions': '再显示 {count} 个会话',
  'globalSearch.currentSession': '当前会话',
  'globalSearch.archived': '已归档',
  'globalSearch.inParent': '位于 {parent}',

  'globalSearch.searchMessages': '在消息中搜索“{query}”',
  'globalSearch.searchInSession': '在“{session}”中搜索“{query}”',
  'globalSearch.searching': '正在搜索消息…',
  'globalSearch.noMessages': '没有找到消息。',
  'globalSearch.messagesFailed': '消息搜索失败：{error}',
  'globalSearch.retry': '重试',
  'globalSearch.showAllResults': '在搜索标签页中查看全部结果',
  'globalSearch.unavailable.off': '此服务器未启用消息搜索。',
  'globalSearch.unavailable.starting': '消息搜索正在准备中。',
  'globalSearch.unavailable.down': '消息搜索暂时不可用。',
  'globalSearch.you': '你：{text}',
  'globalSearch.unavailableHit': '原始消息不可用。',

  'globalSearch.reference': '{session} 中的 msg#{range}',
  'globalSearch.referenceChecking': '正在查找 msg#{range}…',
  'globalSearch.referenceMissing': '该引用处没有消息。',
  'globalSearch.referenceNoSession': '没有会话 {session}。',
  'globalSearch.referenceNeedsSession': '请先打开一个会话，或粘贴带会话的引用，例如 {example}。',

  'globalSearch.emptyHint': '输入名称查找会话，按 {keys} 搜索消息，或粘贴 {example} 这样的引用。',

  'globalSearch.footer.move': '选择',
  'globalSearch.footer.open': '打开',
  'globalSearch.footer.goToMessage': '跳到消息',
  'globalSearch.footer.searchMessages': '搜索消息',
  'globalSearch.footer.close': '关闭',
}

export default zh
