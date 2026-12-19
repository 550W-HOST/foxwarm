// Management › Tool authorization: the global policy's YAML editor, save feedback and the
// expanded-rules preview of a scripted policy.
export default {
  'toolAuthorization.description': 'Rules that decide which tools Agents and connected clients can use.',
  'toolAuthorization.absent': 'No policy yet. Agents can use every tool their own rules allow; connected clients can’t use any.',
  // The reason is the server's own text.
  'toolAuthorization.invalid': 'The saved policy is invalid, so Agents can’t respond and no tool can run until it’s fixed: {error}',
  'toolAuthorization.editor': 'Tool authorization YAML editor',
  'toolAuthorization.save': 'Save policy',
  'toolAuthorization.saving': 'Saving…',
  'toolAuthorization.saved': 'Policy saved. It applies from the next tool call.',
  'toolAuthorization.savedWithWarnings': 'Policy saved. {warnings}',
  'toolAuthorization.conflict': 'This policy changed after you opened it. Reload to get the current version; your edits will be discarded.',
  'toolAuthorization.reload': 'Reload policy',
  'toolAuthorization.preview': 'Preview rules',
  'toolAuthorization.previewing': 'Previewing…',
  'toolAuthorization.expanded': 'Expanded rules',
  'toolAuthorization.invalidBadge': 'Invalid',
  'toolAuthorization.ruleCount': {
    one: '{count} rule',
    other: '{count} rules',
  },
  'toolAuthorization.noRules': 'No rules',
  'toolAuthorization.draft': 'Draft',
  'toolAuthorization.noRulesGenerated': 'No rules generated.',
  // The action is the policy's own value (allow, ask, deny).
  'toolAuthorization.defaultAction': 'Calls that match no rule: {action}',
  'toolAuthorization.error.load': 'Failed to load the policy ({status})',
  'toolAuthorization.error.save': 'Failed to save the policy ({status})',
  'toolAuthorization.error.preview': 'Couldn’t preview the rules.',
} as const
