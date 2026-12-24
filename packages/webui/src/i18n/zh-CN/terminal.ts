import type en from '../en/terminal'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'terminal.status.connecting': '正在连接…',
  'terminal.status.ready': '就绪',
  'terminal.status.disconnected': '已断开',
  'terminal.status.closed': '已退出',
  'terminal.status.error': '出错',
  'terminal.node': '节点 {node}',
  'terminal.pid': 'PID {pid}',
  'terminal.reconnect': '重新连接',
  'terminal.reconnecting': '正在重新连接…',
  'terminal.loading': '正在加载终端…',
  'terminal.error.lookup': '无法查找终端',
  'terminal.error.list': '无法列出终端',
  'terminal.error.create': '无法创建终端',
  'terminal.error.stream': '终端数据流出错',
  'terminal.error.connection': '与终端的连接断开了',
  'terminal.error.tooMuchInput': '连接期间输入的内容过多，已丢弃。终端就绪后请重新输入。',
  'terminal.error.kill': '无法终止终端（{status}）',

  'terminal.keyboard.show': '显示网页键盘',
  'terminal.keyboard.specialKeys': '终端特殊按键',
  'terminal.keyboard.native': '系统键盘',
  'terminal.keyboard.collapse': '收起键盘',
  'terminal.keyboard.more': '更多',
  'terminal.keyboard.copy': '复制',
  'terminal.keyboard.paste': '粘贴',
  'terminal.keyboard.nothingSelected': '没有选中内容',
  'terminal.keyboard.copyUnavailable': '无法复制',
  'terminal.keyboard.copied': '已复制',
  'terminal.keyboard.copyBlocked': '复制被浏览器阻止',
  'terminal.keyboard.pasteUnavailable': '无法粘贴',
  'terminal.keyboard.clipboardEmpty': '剪贴板是空的',
  'terminal.keyboard.pasted': '已粘贴',
  'terminal.keyboard.pasteBlocked': '粘贴被浏览器阻止',
}

export default zh
