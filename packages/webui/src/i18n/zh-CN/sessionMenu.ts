import type en from '../en/sessionMenu'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'sessionMenu.title': '会话选项',
  'sessionMenu.open': '打开会话选项',
  'sessionMenu.voice': '语音按钮',
  'sessionMenu.node': '执行节点',
  'sessionMenu.nodeNone': '无',
  'sessionMenu.input': '发送快捷键',
  'sessionMenu.sendKey': '按 {key} 发送',
  'sessionMenu.chat': '显示',
  'sessionMenu.timelineView': '时间线视图',
  'sessionMenu.view.detailed': '详细',
  'sessionMenu.view.grouped': '分组',
  'sessionMenu.view.conversation': '对话',
  'sessionMenu.view.detailedDetail': '每条消息和每次工具调用',
  'sessionMenu.view.groupedDetail': '消息之间的工具调用合成一组',
  'sessionMenu.view.conversationDetail': '只看消息，过程收成一行',
  'sessionMenu.toolTitles': '工具卡片标题',
  'sessionMenu.toolTitles.summary': '摘要',
  'sessionMenu.toolTitles.command': '命令',
  'sessionMenu.showInterAgent': '显示 Agent 间消息',
  'sessionMenu.showCommentary': '显示过程说明',
  'sessionMenu.fullWidth': '全宽',
  'sessionMenu.showUsage': '显示用量标记',
  'sessionMenu.advanced': '高级',
  'sessionMenu.prewarm': '压缩预热',
  'sessionMenu.prewarm.default': '自动',
  'sessionMenu.prewarm.error': '无法更新压缩预热设置。',
  'sessionMenu.prewarm.warning': '此模型已关闭后台压缩，回合中无法预热。',
  'sessionMenu.showMetadata': '显示用户消息元数据',
  'sessionMenu.debugInfo': '调试信息',
  'sessionMenu.deleteMessages': '删除消息…',
}

export default zh
