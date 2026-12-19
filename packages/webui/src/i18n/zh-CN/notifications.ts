import type en from '../en/notifications'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'notifications.permission.title': '浏览器权限',
  'notifications.permission.lead': '在这个浏览器里打开 Foxwarm 时会显示通知。这些设置只对这个浏览器生效。',
  'notifications.permission.status': '状态：{state}',
  'notifications.permission.granted': '已允许',
  'notifications.permission.denied': '已阻止',
  'notifications.permission.default': '尚未请求',
  'notifications.permission.unsupported': '不支持',
  'notifications.permission.allow': '允许通知',
  'notifications.permission.blocked': '这个网站的通知已被阻止。请在浏览器的网站设置里允许通知。',
  'notifications.permission.noSupport': '这个浏览器不支持通知。',
  'notifications.questions.title': 'Agent 的提问',
  'notifications.questions.lead': 'Agent 在你没有查看的会话里向你提问时通知你。',
  'notifications.questions.all': '所有会话',
  'notifications.questions.allHint': '任何会话向你提问时都通知。',
  'notifications.questions.watched': '仅开启了通知的会话',
  'notifications.questions.watchedHint': '只通知在会话菜单里开启了「空闲时通知」的会话。',
  'notifications.questions.off': '关闭',
  'notifications.questions.offHint': '提问仍会显示在会话列表和对话里。',
  'notifications.idle.title': '会话空闲时',
  'notifications.idle.lead': '想在会话完成工作时收到通知，请在该会话的菜单里开启「空闲时通知」。',
  'notifications.browser.idle': '会话已空闲',
  'notifications.browser.failed': '请求失败',
  'notifications.browser.approval': '需要审批',
  'notifications.browser.question': '有问题等你回答',
}

export default zh
