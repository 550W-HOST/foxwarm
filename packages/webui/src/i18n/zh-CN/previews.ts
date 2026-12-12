import type en from '../en/previews'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'previews.ports': '端口',
  'previews.portsOn': '{node} 上的端口',
  'previews.port': '端口',
  'previews.open': '打开',
  'previews.openNew': '在新窗口中打开',
  'previews.openPort': '在新窗口中打开端口 {port}',
  'previews.close': '关闭端口列表',
  'previews.listening': '监听中',
  'previews.previews': '预览',
  'previews.refresh': '刷新端口列表',
  'previews.unsupported': '此节点不提供端口列表。请在上方输入端口。',
  'previews.emptyPorts': '没有正在监听的端口。',
  'previews.emptyPreviews': '还没有预览。',
  'previews.delete': '删除预览',
  'previews.deletePort': '删除端口 {port} 的预览',
  'previews.invalidPort': '请输入 1 到 65535 之间的端口。',
  'previews.blocked': '浏览器拦截了新窗口。请允许此网站的弹出窗口后重试。',
  'previews.loadFailed': '无法加载端口，请重试。',
  'previews.openFailed': '无法打开预览，请重试。',
  'previews.deleteFailed': '无法删除预览，请重试。',
  'previews.limit': '预览数量已达上限。请先删除一个预览，再打开新的。',
  'previews.nodeUnavailable': '此节点不可用。',
  'previews.unavailable': '此节点不支持预览。',
  'previews.forbidden': '你没有使用预览的权限。',
  'previews.opening': '正在打开预览…',
  'previews.title': '预览',
  'previews.invalidLink': '此预览链接无效。',
  'previews.deleted': '此预览不存在或已被删除。',
  'previews.tryAgain': '重试',
  'previews.goHome': '前往 Foxwarm',
  'previews.requestFailed': '无法完成请求。',
}

export default zh
