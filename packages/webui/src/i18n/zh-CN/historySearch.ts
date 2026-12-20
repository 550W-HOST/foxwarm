import type en from '../en/historySearch'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'historySearch.title': '搜索',
  'historySearch.submit': '搜索消息',
  'historySearch.clear': '清除搜索',
  'historySearch.scope.agent': 'Agent',
  'historySearch.scope.session': '会话',
  'historySearch.scope.all': '全部',
  'historySearch.allAgents': '所有 Agent',
  'historySearch.allSessions': '所有会话',
  'historySearch.chooseSession': '查找会话',
  'historySearch.resultCount': '{count} 条结果',
  'historySearch.openAtMessage': '在消息处打开',
  'historySearch.keyboardHint': '也可以按键盘上的“搜索”键。',
  'historySearch.unavailable': '原始消息不可用。',
  'historySearch.cachedExcerpt': '缓存的摘录：{excerpt}',
  'historySearch.fact': '匹配的记忆事实：{text}',
  'historySearch.factKind': '匹配的记忆事实（{kind}）：{text}',

  'historySearch.hint.checking': '正在检查搜索是否可用…',
  'historySearch.hint.temporarilyUnavailable': '消息搜索暂时不可用。你仍然可以打开消息引用，例如 sessionId=… msg#123。',
  'historySearch.hint.unavailable': '此服务器未启用消息搜索。你仍然可以打开消息引用，例如 sessionId=… msg#123。',
  'historySearch.hint.unknown': '无法检查搜索是否可用。你仍然可以打开精确的消息引用。',

  'historySearch.range.messages': '消息',
  'historySearch.range.selected': '已选 msg#{start}–{end}',
  'historySearch.range.shown': '已显示 {start}–{end}',
  'historySearch.range.loadEarlier': '加载更早的消息',
  'historySearch.range.loadLater': '加载更晚的消息',
  'historySearch.range.continue': '继续加载所选范围',
  'historySearch.range.label': '{action}，{range}',

  'historySearch.error.load': '无法加载历史记录。',
  'historySearch.error.disabled': '此服务器未启用消息搜索。',
  'historySearch.error.unavailable': '消息搜索暂时不可用，请稍后再试。',
  'historySearch.error.empty': '请输入搜索内容或消息引用。',
  'historySearch.error.chooseSession': '要打开消息引用，请先选择会话。',
  'historySearch.error.notFound': '在该引用处没有找到归档消息。',
}

export default zh
