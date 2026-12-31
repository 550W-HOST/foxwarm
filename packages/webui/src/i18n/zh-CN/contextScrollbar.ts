import type en from '../en/contextScrollbar'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'contextScrollbar.legend.snapshot': '系统提示词快照',
  'contextScrollbar.legend.system': '系统事件',
  'contextScrollbar.legend.tools': '工具调用',
  'contextScrollbar.legend.user': '用户输入',
  'contextScrollbar.legend.reasoning': '模型推理',
  'contextScrollbar.legend.model': '模型内容',
  'contextScrollbar.legend.free': '剩余上下文',
  'contextScrollbar.legend.untilCompaction': '压缩前剩余',
  'contextScrollbar.scale.header': '刻度',
  'contextScrollbar.scale.tokens': 'token 数',
  'contextScrollbar.scale.tokensLogarithmic': 'token 数（对数）',
  'contextScrollbar.scale.renderedHeight': '渲染高度',
  'contextScrollbar.display': '显示',
  'contextScrollbar.showScrollbar': '显示滚动条',
  'contextScrollbar.showMinimap': '显示缩略图',
  'contextScrollbar.label': '上下文概览',
  'contextScrollbar.scrollbar': '上下文概览滚动条',
  'contextScrollbar.usage': '上下文用量',
  'contextScrollbar.usageButton': '上下文用量 {percent}%，查看详情',
  'contextScrollbar.usageButtonUnknown': '上下文用量未知，查看详情',
  'contextScrollbar.usedOfCapacity': '已用 {used} / {capacity}',
  'contextScrollbar.compactsAtFull': '达到 100% 时自动压缩',
  'contextScrollbar.compactsAtFullWindow': '达到 100% 时自动压缩 · 上下文窗口 {window}',
  'contextScrollbar.memory': 'Agent 记忆：{size} KB · 约 {tokens} token',
  'contextScrollbar.memoryOver': '超过 {percent}% 的记忆上限',
  'contextScrollbar.estimated': '估算的上下文',
  'contextScrollbar.unknown': '未知',
}

export default zh
