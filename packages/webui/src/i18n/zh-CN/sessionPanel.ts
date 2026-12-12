import type en from '../en/sessionPanel'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'sessionPanel.label': '会话面板：{name}',
  'sessionPanel.show': '显示会话面板',
  'sessionPanel.hide': '隐藏会话面板',
  'sessionPanel.showShortcut': '显示会话面板（{shortcut}）',
  'sessionPanel.hideShortcut': '隐藏会话面板（{shortcut}）',
  'sessionPanel.menuItem': '会话面板',
  'sessionPanel.resize': '调整会话面板宽度',
  'sessionPanel.requests': '需要你回答',
  'sessionPanel.ownRequests': '本会话有 {count} 个待处理请求',
  'sessionPanel.showInDock': '查看',
  'sessionPanel.children': '子会话',
  'sessionPanel.noChildren': '没有子会话',
  'sessionPanel.showFinished': '显示已完成（{count}）',
  'sessionPanel.hideFinished': '隐藏已完成',
  'sessionPanel.truncated': '显示 {shown} / {total}',
  'sessionPanel.state.done': '已完成',
  'sessionPanel.state.stopped': '已停止',
  'sessionPanel.open': '打开 {name}',
}

export default zh
