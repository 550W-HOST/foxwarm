import type en from '../en/systemNodes'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'systemNodes.summary': '在线 {online} · 共 {total}',
  'systemNodes.thisServer': '本服务器',
  'systemNodes.connected': '已连接',
  'systemNodes.active': '（{count} 个正在运行）',
  'systemNodes.moreActions': '{node} 的更多操作',
  'systemNodes.startCommand': '启动命令',
  'systemNodes.delete': '删除',
  'systemNodes.reconnect': '重新连接',
  'systemNodes.type.app': 'Foxwarm Node 应用',
  'systemNodes.type.appWindows': 'Foxwarm Node 应用 · Windows',
  'systemNodes.type.appMacos': 'Foxwarm Node 应用 · macOS',
  'systemNodes.details': '{node} 的详情',
  'systemNodes.lastSeenAt': '最后在线 {time}',
  'systemNodes.sessionsCell': '会话 {sessions}',
  'systemNodes.column.node': '节点',
  'systemNodes.column.status': '状态',
  'systemNodes.column.type': '类型',
  'systemNodes.column.lastSeen': '最后在线',
  'systemNodes.column.sessions': '会话',
  'systemNodes.column.actions': '操作',
}

export default zh
