import type en from '../en/toolAuthorization'
import type { Translation } from '../types'

const zh: Translation<typeof en> = {
  'toolAuthorization.description': '这些规则决定 Agent 和已连接的客户端可以使用哪些工具。',
  'toolAuthorization.absent': '还没有策略。Agent 可以使用自身规则允许的所有工具；已连接的客户端不能使用任何工具。',
  'toolAuthorization.invalid': '已保存的策略无效。修好之前，Agent 无法回复，所有工具都不能运行：{error}',
  'toolAuthorization.examples.start': '要启用某条规则，去掉 rules: 和这条规则各行开头的 #。',
  'toolAuthorization.examples.order': '规则按顺序匹配，第一条命中的规则生效。Agent 自己的规则还可以进一步收紧权限。',
  'toolAuthorization.examples.readOnly': '节点只读：把 exact 的值换成节点 ID。',
  'toolAuthorization.examples.exec': '执行任何命令前都需要审批。',
  'toolAuthorization.examples.write': '写入 master 上的这个目录前需要审批。请按需修改路径。',
  'toolAuthorization.nodeSelector': '此节点的选择条件：{selector}',
  'toolAuthorization.error.field': '第 {line} 行，第 {column} 列：不支持字段 {path}。可用字段：{fields}。',
  'toolAuthorization.error.rule': '规则 {id}：{message}',
  'toolAuthorization.editor': '工具授权 YAML 编辑器',
  'toolAuthorization.save': '保存策略',
  'toolAuthorization.saved': '策略已保存，从下一次工具调用起生效。',
  'toolAuthorization.savedWithWarnings': '策略已保存。{warnings}',
  'toolAuthorization.conflict': '打开后这个策略已被修改。重新加载以获取当前版本，你的编辑将被丢弃。',
  'toolAuthorization.reload': '重新加载策略',
  'toolAuthorization.preview': '预览规则',
  'toolAuthorization.previewing': '正在预览…',
  'toolAuthorization.expanded': '展开后的规则',
  'toolAuthorization.selfOnly': '不生效',
  'toolAuthorization.invalidBadge': '无效',
  'toolAuthorization.ruleCount': '{count} 条规则',
  'toolAuthorization.noRules': '没有规则',
  'toolAuthorization.draft': '草稿',
  'toolAuthorization.noRulesGenerated': '没有生成规则。',
  'toolAuthorization.defaultAction': '不匹配任何规则的调用：{action}',
  'toolAuthorization.error.load': '无法加载策略（{status}）',
  'toolAuthorization.error.save': '无法保存策略（{status}）',
  'toolAuthorization.error.preview': '无法预览规则。',
}

export default zh
