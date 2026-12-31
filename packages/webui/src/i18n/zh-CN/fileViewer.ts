import type en from '../en/fileViewer'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'fileViewer.link.view': '查看',
  'fileViewer.link.openInCode': '在 Code 中打开',
  'fileViewer.link.download': '下载',
  'fileViewer.link.downloading': '正在下载…',
  'fileViewer.link.copyPath': '复制路径',
  'fileViewer.link.newTab': '在新标签页中打开',
  'fileViewer.markdownView': 'Markdown 视图',
  'fileViewer.rendered': '渲染',
  'fileViewer.source': '源码',
  'fileViewer.more': '更多',
  'fileViewer.wrap': '自动换行',
  'fileViewer.unsupported': '无法预览此文件。',
  'fileViewer.tooLarge': '文件太大，无法预览。',
  'fileViewer.loadFailed': '无法加载此文件。',
  'fileViewer.overLimit': '超过 {limit} 上限',
  'fileViewer.partial': '仅显示前 {shown}（共 {total}）。',
  'fileViewer.partialUnknown': '仅显示前 {shown}。',
}

export default zh
