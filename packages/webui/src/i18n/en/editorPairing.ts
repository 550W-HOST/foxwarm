// Management › Nodes: pairing requests from editors that connect to Foxwarm, and the editors
// already paired.
export default {
  'editorPairing.title': 'Editor pairing',
  'editorPairing.description': 'Approve editors that connect to Foxwarm, and manage the editors already paired.',
  'editorPairing.loadFailed': 'Couldn’t load editor pairing.',
  'editorPairing.actionFailed': 'The change failed ({status}).',
  'editorPairing.device': 'Device',
  'editorPairing.identity': 'Identity',
  'editorPairing.code': 'Pairing code',
  'editorPairing.agents': 'Agents',
  'editorPairing.agentsPlaceholder': 'Choose Agents…',
  'editorPairing.agentsHelp': 'Choose one or more Agents. The editor creates Sessions in them.',
  'editorPairing.modelSelection': 'Change models',
  'editorPairing.modelSelectionHelp': 'Let the editor change a Session’s model and reasoning effort.',
  'editorPairing.usage': 'View usage',
  'editorPairing.usageHelp': 'Let the editor show a Session’s context usage and limit.',
  'editorPairing.listSeparator': ' · ',

  'editorPairing.pending.title': 'Pending requests',
  'editorPairing.pending.help': 'Check the pairing code shown in the CLI and confirm the device is the editor’s computer before approving.',
  'editorPairing.pending.new': 'New pairing',
  'editorPairing.pending.rotate': 'Existing identity',
  'editorPairing.rotate.note': 'Approving replaces this identity’s token and keeps its Agents, permissions and Sessions. The old token stops working right away, and Agents and permissions can’t be changed here.',

  'editorPairing.disclosure.agents': "After approval, the editor can use the selected Agents' tools and memory. While it's connected, its Sessions can work with any file or command on the device, not only the project folder.",

  'editorPairing.approve': 'Approve',
  'editorPairing.approving': 'Approving…',
  'editorPairing.reject': 'Reject',
  'editorPairing.rejecting': 'Rejecting…',
  'editorPairing.revoke': 'Revoke…',
  'editorPairing.revokeConfirm': 'Revoke',
  'editorPairing.revokeTitle': 'Revoke editor?',
  'editorPairing.revokeBody': 'The editor disconnects and Sessions bound to it can no longer use that device. The Sessions stay in Foxwarm.',

  'editorPairing.notice.approved': 'Approved {device}.',
  'editorPairing.notice.rotated': 'Replaced the token for {identity}.',
  'editorPairing.notice.rejected': 'Rejected the request from {device}.',
  'editorPairing.notice.revoked': 'Revoked {identity}.',

  'editorPairing.editors.title': 'Paired editors',
  'editorPairing.editors.agentList': 'Agents: {agents}',
  'editorPairing.editors.noPermissions': 'No extra permissions',
} as const
