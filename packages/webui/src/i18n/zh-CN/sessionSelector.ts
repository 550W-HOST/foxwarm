import type en from '../en/sessionSelector'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'sessionSelector.requestFailed': '请求失败（{status}）',
  'sessionSelector.loadFailed': '无法加载会话。',
  'sessionSelector.searchFailed': '无法搜索会话。',
  'sessionSelector.search': '搜索会话',
  'sessionSelector.change': '更换会话',
  'sessionSelector.clear': '清除',
  'sessionSelector.searching': '正在搜索…',
  'sessionSelector.typeToSearch': '输入以搜索会话。',
  'sessionSelector.noResults': '未找到会话。',
}

export default zh
