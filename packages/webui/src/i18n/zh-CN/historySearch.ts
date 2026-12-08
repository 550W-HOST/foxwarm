import type en from '../en/historySearch'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'historySearch.title': '搜索历史',
  'historySearch.mobileTitle': '搜索',
  'historySearch.queryLabel': '搜索内容或消息引用',
  'historySearch.queryPlaceholder': '搜索对话，或粘贴 sessionId=… msg#123',
  'historySearch.submit': '搜索',
  'historySearch.agent': 'Agent（可选）',
  'historySearch.allAgents': '所有 Agent',
  'historySearch.session': '会话（可选）',
  'historySearch.allSessions': '所有会话',
  'historySearch.searching': '正在搜索…',
  'historySearch.noResults': '没有找到历史记录。',
  'historySearch.unavailable': '原始消息不可用。',
  'historySearch.cachedExcerpt': '缓存的摘录：{excerpt}',
  'historySearch.fact': '匹配的记忆事实：{text}',
  'historySearch.factKind': '匹配的记忆事实（{kind}）：{text}',

  'historySearch.hint.checking': '正在检查搜索是否可用…',
  'historySearch.hint.platform': '语义搜索由平台提供。',
  'historySearch.hint.platformUnavailable': '平台提供的语义搜索暂时不可用。你仍然可以打开精确的消息引用。',
  'historySearch.hint.unavailable': '对话搜索不可用。你仍然可以打开精确的消息引用，例如 sessionId=… msg#123。',
  'historySearch.hint.unavailableReason': '对话搜索不可用，但你仍然可以打开精确的消息引用，例如 sessionId=… msg#123。原因：{reason}',
  'historySearch.hint.unknown': '无法检查搜索是否可用。你仍然可以打开精确的消息引用。',

  'historySearch.range.messages': '消息',
  'historySearch.range.selected': '已选 msg#{start}–{end}',
  'historySearch.range.shown': '已显示 {start}–{end}',
  'historySearch.range.loadEarlier': '加载更早的消息',
  'historySearch.range.loadLater': '加载更晚的消息',
  'historySearch.range.continue': '继续加载所选范围',
  'historySearch.range.label': '{action}，{range}',

  'historySearch.error.load': '无法加载历史记录。',
  'historySearch.error.empty': '请输入搜索内容或消息引用。',
  'historySearch.error.chooseSession': '要打开消息引用，请先选择会话。',
  'historySearch.error.notFound': '在该引用处没有找到归档消息。',
}

export default zh
