import type en from '../en/boot'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'boot.loading': '正在加载 Foxwarm',
  'boot.openingSpace': '正在打开你的空间…',
  'boot.failedTitle': 'Foxwarm 无法加载',
  'boot.updateTitle': '有新版本可用',
  'boot.partialTitle': '部分功能无法加载',
  'boot.reloadBlocked': '请先完成发送或保存草稿，再重新加载。',
  'boot.retry': '请重新加载以重试。',
  'boot.keepWorking': '你可以继续工作，也可以重新加载以重试。',
  'boot.reload': '重新加载',
  'boot.dismiss': '关闭',
  'boot.errorDetails': '错误详情',
  'boot.unexpectedError': '启动时发生意外错误。',
  'boot.moduleFailed': '无法加载应用模块：{url}',
  'boot.resourceFailed': '无法加载应用资源：{url}',
  'boot.confirmReload': '要重新加载 Foxwarm 吗？请先保存未保存的修改。',
}

export default zh
