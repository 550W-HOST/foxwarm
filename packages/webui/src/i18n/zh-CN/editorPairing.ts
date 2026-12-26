import type en from '../en/editorPairing'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'editorPairing.title': '编辑器配对',
  'editorPairing.description': '批准接入 Foxwarm 的编辑器，管理已配对的编辑器。',
  'editorPairing.loadFailed': '无法加载编辑器配对。',
  'editorPairing.actionFailed': '操作失败（{status}）。',
  'editorPairing.device': '设备',
  'editorPairing.identity': '身份',
  'editorPairing.code': '配对码',
  'editorPairing.agents': 'Agent',
  'editorPairing.agentsPlaceholder': '选择 Agent…',
  'editorPairing.agentsHelp': '选择一个或多个 Agent，编辑器可以在它们下面创建会话。',
  'editorPairing.modelSelection': '切换模型',
  'editorPairing.modelSelectionHelp': '允许编辑器修改会话的模型和推理强度。',
  'editorPairing.usage': '查看用量',
  'editorPairing.usageHelp': '允许编辑器查看会话的上下文用量和上限。',
  'editorPairing.listSeparator': ' · ',

  'editorPairing.pending.title': '待配对请求',
  'editorPairing.pending.help': '批准前，请核对 CLI 终端中显示的配对码，并确认设备是编辑器所在的电脑。',
  'editorPairing.pending.new': '新配对',
  'editorPairing.pending.rotate': '已有身份',
  'editorPairing.rotate.note': '批准后会更换这个身份的令牌，沿用现有的 Agent、权限和会话，旧令牌随即失效；不能在这里修改 Agent 和权限。',

  'editorPairing.disclosure.agents': '批准后，编辑器可以使用所选 Agent 的工具和记忆。连接期间，它的会话可以操作设备上的所有文件和命令，不限于项目目录。',

  'editorPairing.approve': '批准',
  'editorPairing.approving': '正在批准…',
  'editorPairing.reject': '拒绝',
  'editorPairing.rejecting': '正在拒绝…',
  'editorPairing.revoke': '撤销…',
  'editorPairing.revokeConfirm': '撤销',
  'editorPairing.revokeTitle': '撤销这个编辑器？',
  'editorPairing.revokeBody': '撤销后，编辑器会断开连接，绑定到它的会话不能再使用该设备。会话仍保留在 Foxwarm 中。',

  'editorPairing.notice.approved': '已批准 {device}。',
  'editorPairing.notice.rotated': '已更换 {identity} 的令牌。',
  'editorPairing.notice.rejected': '已拒绝来自 {device} 的请求。',
  'editorPairing.notice.revoked': '已撤销 {identity}。',

  'editorPairing.editors.title': '已配对的编辑器',
  'editorPairing.editors.agentList': 'Agent：{agents}',
  'editorPairing.editors.noPermissions': '无附加权限',
}

export default zh
