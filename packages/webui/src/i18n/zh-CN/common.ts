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
  'common.nodeLabel': '节点：{node}',
  'common.back': '返回',
  'common.sentences': '{first}{second}',
}

export default zh
