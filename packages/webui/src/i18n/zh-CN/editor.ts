import type en from '../en/editor'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'editor.label': '代码编辑器',
  'editor.fallbackReadOnly': '高级编辑功能不可用。',
  'editor.fallback': '高级编辑功能不可用。你仍然可以编辑并保存此 YAML。',
  'editor.phrase.find': '查找',
  'editor.phrase.replace': '替换',
  'editor.phrase.next': '下一个',
  'editor.phrase.previous': '上一个',
  'editor.phrase.all': '全部',
  'editor.phrase.matchCase': '区分大小写',
  'editor.phrase.regexp': '正则表达式',
  'editor.phrase.byWord': '全字匹配',
  'editor.phrase.replaceOne': '替换',
  'editor.phrase.replaceAll': '全部替换',
  'editor.phrase.close': '关闭',
  'editor.phrase.currentMatch': '当前匹配',
  'editor.phrase.onLine': '位于行',
  'editor.phrase.replacedMatches': '已替换 $ 处匹配',
  'editor.phrase.replacedMatchOnLine': '已替换第 $ 行的匹配',
  'editor.phrase.goToLine': '转到行',
  'editor.phrase.go': '转到',
  'editor.phrase.foldedLines': '已折叠行',
  'editor.phrase.unfoldedLines': '已展开行',
  'editor.phrase.to': '至',
  'editor.phrase.foldLine': '折叠此行',
  'editor.phrase.unfoldLine': '展开此行',
  'editor.phrase.foldedCode': '已折叠的代码',
  'editor.phrase.unfold': '展开',
  'editor.phrase.completions': '补全建议',
  'editor.phrase.diagnostics': '诊断',
  'editor.phrase.noDiagnostics': '没有诊断',
  'editor.phrase.selectionDeleted': '已删除所选内容',
  'editor.phrase.controlCharacter': '控制字符',
}

export default zh
