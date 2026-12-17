import type en from '../en/platformModels'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'platformModels.title': '平台模型',
  'platformModels.subtitle': '可直接使用，无需 API 密钥。',
  'platformModels.sourceLabel': '模型来源',
  'platformModels.listTitle': '可用模型',
  'platformModels.defaultModel': '平台默认模型',
  'platformModels.usage': '本周已用 {spent}，预算 {budget}',
  'platformModels.resets': '{time} 重置',
  'platformModels.left': '剩余 {amount}',
  'platformModels.weekStart': '本周从 {time} 开始',
  'platformModels.budgetTitle': '平台模型每周预算',
  'platformModels.budgetScope': '只有平台模型计入此预算。',
  'platformModels.exhausted': '本周预算已用完。',
  'platformModels.off': '平台模型当前不可用。',
  'platformModels.allowanceExhausted': '本周额度已用完，{date}（{weekday}）{time} 恢复。',
  'platformModels.historyKept': '对话和记忆都会保留。',
  'platformModels.ownUnaffected': '你自己添加的模型不受影响。',
  'platformModels.addOwn': '想现在继续用，可以添加你自己的模型。',
  'platformModels.spendWriteFailed': '暂时无法保存平台模型用量，请稍后重试。',
  'platformModels.model': '模型',
  'platformModels.context': '上下文',
  'platformModels.input': '输入',
  'platformModels.cached': '缓存输入',
  'platformModels.output': '输出',
  'platformModels.longContext': '输入超过 {tokens} token 时：输入 {input}，输出 {output}',
  'platformModels.prices': '价格单位：美元 / 百万 token。',
  'platformModels.loadFailed': '无法加载平台模型。',
  'platformModels.ownTitle': '你自己的模型',
  'platformModels.ownEmpty': '平台模型已可直接使用，添加你自己的服务是可选的。',
  'platformModels.ownSubtitle': '使用你自己的 API 密钥添加服务。这些模型不计入每周预算。',
  'platformModels.collisions': '以下名称已被平台模型使用，你配置中的同名条目不会生效：{names}',
}

export default zh
