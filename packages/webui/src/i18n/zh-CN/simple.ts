import type en from '../en/simple'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'simple.choice.title': '你想怎样使用 Foxwarm？',
  'simple.choice.simple.title': '简洁模式',
  'simple.choice.simple.description': '只有一个对话。有什么需要直接说，耗时的工作会在后台进行，结果会回到这里。',
  'simple.choice.full.title': '完整模式',
  'simple.choice.full.description': '完整的工作台：多个对话并排、文件、终端和全部设置。',
  'simple.choice.later': '之后随时可以在菜单中切换。',
  'simple.choice.continue': '继续',
  'simple.choice.failed': '无法保存你的选择，请重试。',
  'simple.header.newTopic': '新话题',
  'simple.header.menu': '菜单',
  'simple.header.untitled': '新对话',
  'simple.newTopicFailed': '无法开始新话题。',
  'simple.menu.topics': '之前的话题',
  'simple.menu.noTopics': '还没有之前的话题',
  'simple.menu.topicsFailed': '无法加载话题。',
  'simple.menu.current': '当前',
  'simple.menu.appearance': '外观',
  'simple.menu.models': '模型设置',
  'simple.menu.switchToFull': '切换到完整模式',
  'simple.menu.switchToSimple': '切换到简洁模式',
  'simple.menu.switchFailed': '无法切换模式。',
  'simple.background.title': '后台工作',
  'simple.background.untitled': '未命名的工作',
  'simple.background.open': '查看“{name}”的进度',
  'simple.background.state.running': '进行中',
  'simple.background.state.waiting': '等你处理',
  'simple.background.state.done': '已完成',
  'simple.background.state.failed': '失败',
  'simple.background.state.stopped': '已停止',
  'simple.dock.keepsWorking': '这个问题未回答时，工作会继续进行。',
  'simple.child.viewOnly': '仅查看',
  'simple.child.label': '“{name}”的进度',
}

export default zh
