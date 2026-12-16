import type en from '../en/systemWebhooks'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'systemWebhooks.intro': '每个 Webhook 都是管理 › 配置文件中的一个访问身份。',
  'systemWebhooks.summary': '{webhooks} 个 Webhook · {attention} 个需要处理',
  'systemWebhooks.empty': '还没有 Webhook。在管理 › 配置文件中添加一个带 {surface} 入口的身份，即可接收来自 GitHub、Cloudflare 或你自己的工具的事件。',
  'systemWebhooks.noDeliveries': '尚未收到投递',
  'systemWebhooks.sessionUnavailable': '会话不可用',
  'systemWebhooks.copyAddress': '复制地址',

  'systemWebhooks.outcome.delivered': '已送达',
  'systemWebhooks.outcome.duplicate': '重复',
  'systemWebhooks.outcome.ignored': '已忽略',
  'systemWebhooks.outcome.queued': '排队中',
  'systemWebhooks.outcome.running': '运行中',
  'systemWebhooks.outcome.completed': '已完成',
  'systemWebhooks.outcome.interrupted': '停机时中断',
  'systemWebhooks.outcome.paused': '已暂停',
  'systemWebhooks.outcome.failed': '失败',
  'systemWebhooks.outcome.rejected': '已拒绝',
  'systemWebhooks.outcome.rateLimited': '已限流',
  'systemWebhooks.outcome.unavailable': '未送达',

  'systemWebhooks.verify.github': 'GitHub 签名',
  'systemWebhooks.verify.bearer': 'Bearer 令牌',
  'systemWebhooks.verify.header': '{header} 中的密钥',
  'systemWebhooks.verify.headerUnnamed': '请求头中的密钥',
  'systemWebhooks.action.toolscript': '运行 ToolScript 处理程序',
  'systemWebhooks.action.message': '向会话发送消息',
  'systemWebhooks.action.messageQuiet': '向会话发送消息，但不唤醒它',

  'systemWebhooks.inspector.emptyTitle': '选择一个 Webhook',
  'systemWebhooks.inspector.emptyText': '查看它的地址、投递去向和最近收到的内容。',
  'systemWebhooks.inspector.address': '地址',
  'systemWebhooks.inspector.localUrl': '在管理 › 配置文件中把 {key} 设为外部服务访问 Foxwarm 所用的地址。',
  'systemWebhooks.inspector.delivery': '投递',
  'systemWebhooks.inspector.openTarget': '打开目标会话',
  'systemWebhooks.inspector.targetMissing': '{session} 不可用。在它存在之前，投递都会被拒绝。',
  'systemWebhooks.inspector.recent': '最近的投递',
  'systemWebhooks.inspector.deliveryId': '投递 ID',
  'systemWebhooks.inspector.payloadOmitted': '已省略请求内容：之前的投递尚未读取。',
  'systemWebhooks.inspector.nothing': 'Foxwarm 启动以来还没有收到任何内容。',

  'systemWebhooks.field.url': 'URL',
  'systemWebhooks.field.verification': '验证方式',
  'systemWebhooks.field.events': '事件',
  'systemWebhooks.field.allEvents': '所有事件',
  'systemWebhooks.field.session': '会话',
  'systemWebhooks.field.sessionNode': '会话的当前节点',
  'systemWebhooks.field.waiting': '等待中',
  'systemWebhooks.field.deliveries': '{count} 次投递',
  'systemWebhooks.field.refused': '已拒绝',
  'systemWebhooks.field.refusedCount': '{count} 次，因为等待读取的投递过多',
  'systemWebhooks.field.refusedCountLast': '{count} 次，因为等待读取的投递过多，最近一次 {last}',
  'systemWebhooks.field.notVerified': '未通过验证',
  'systemWebhooks.field.unauthorized': '{count} 次，密钥或签名错误',
  'systemWebhooks.field.unauthorizedLast': '{count} 次，密钥或签名错误，最近一次 {last}',

  'systemWebhooks.error.request': 'Webhook 请求失败（{status}）',
}

export default zh
