import type en from '../en/sidebar'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'sidebar.collapse': '收起侧边栏',
  'sidebar.pinOpen': '固定侧边栏',
  'sidebar.expand': '展开侧边栏',
  'sidebar.switchInstance': '切换实例',
  'sidebar.nav.label': '工作区',
  'sidebar.nav.system': '系统',
  'sidebar.nav.systemTitle': '打开系统页',
  'sidebar.nav.tasks': '任务',
  'sidebar.nav.search': '搜索',
  'sidebar.nav.searchTitle': '搜索历史',
  'sidebar.nav.nodes': '节点',
  'sidebar.newSession': '新建会话',
  'sidebar.newSessionOptions': '新建会话选项',
  'sidebar.createSessionFailed': '无法创建会话：{error}',
  'sidebar.mobile.navigation': '主导航',
  'sidebar.mobile.settings': '设置',
  'sidebar.mobile.tools': '工作区工具',
  'sidebar.mobile.terminal': '终端',
  'sidebar.mobile.logs': '日志',
  'sidebar.mobile.closeTools': '关闭工具',
  'sidebar.settings.openSetup': '打开设置',
  'sidebar.settings.menu': '界面设置',
  'sidebar.settings.openMenu': '打开界面设置',
  'sidebar.settings.colorMode': '颜色模式',
  'sidebar.settings.colorMode.auto': '自动',
  'sidebar.settings.colorMode.light': '浅色',
  'sidebar.settings.colorMode.dark': '深色',
  'sidebar.settings.application': '应用',
  'sidebar.settings.reload': '重新加载 WebUI',
  'sidebar.settings.reloadLabel': '重新加载应用',
  'sidebar.settings.reloadTitle': '清除缓存后重新加载应用',
  'sidebar.settings.openLogs': '打开日志',
}

export default zh
