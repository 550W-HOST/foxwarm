import type en from '../en/common'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'common.cancel': '取消',
  'common.unknownError': '未知错误',
  'common.requestFailed': '请求失败（{status}）',
  'common.requestFailedWithText': '请求失败（{status}）：{text}',
  'common.unreachable': '无法连接 Foxwarm，请检查网络后重试。',
  'common.online': '在线',
  'common.offline': '离线',
  'common.unavailable': '不可用',
  'common.loading': '正在加载…',
  'common.agentLabel': 'Agent：{agent}',
  'common.agentNamedLabel': 'Agent：{name}（{agent}）',
  'common.nodeLabel': '节点：{node}',
  'common.back': '返回',
  'common.sentences': '{first}{second}',
  'common.retry': '重试',
  'common.copied': '已复制',
  'common.copy': '复制',
  'common.save': '保存',
  'common.saving': '正在保存…',
  'common.saved': '已保存',
  'common.unsavedChanges': '有未保存的更改',
  'common.delete': '删除',
  'common.clearFilters': '清除筛选',
  'common.close': '关闭',
  'common.refresh': '刷新',
  'common.search': '搜索',
  'common.noMatches': '没有匹配项',
  'common.done': '完成',
  'common.removeItem': '移除 {name}',
  'common.noOptions': '没有可选项',
}

export default zh
