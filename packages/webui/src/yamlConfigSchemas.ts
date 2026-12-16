import {
  AGENT_RULES_SCHEMA,
  APP_CONFIG_SCHEMA,
  KNOWN_PROVIDER_TYPES,
  MODELS_CONFIG_SCHEMA,
  TOOL_AUTHORIZATION_POLICY_SCHEMA,
} from '../../shared/src/configSchemas'

export { AGENT_RULES_SCHEMA, APP_CONFIG_SCHEMA, KNOWN_PROVIDER_TYPES, MODELS_CONFIG_SCHEMA, TOOL_AUTHORIZATION_POLICY_SCHEMA }

const { claudeCode, acpRuntimes, otlp, previewDomain, ...hostedProperties } = APP_CONFIG_SCHEMA.properties
const hostedAppSchema = {
  ...APP_CONFIG_SCHEMA,
  $id: 'https://foxwarm.dev/schemas/hosted-app-config.json',
  properties: hostedProperties,
  not: { anyOf: [{ required: ['claudeCode'] }, { required: ['acpRuntimes'] }, { required: ['otlp'] }, { required: ['previewDomain'] }] },
}

// The schemas the YAML language server applies, by document file name (see yamlDocumentUris.ts).
export const YAML_CONFIG_SCHEMAS = [
  { uri: MODELS_CONFIG_SCHEMA.$id, fileMatch: ['**/foxwarm-models.yaml'], schema: MODELS_CONFIG_SCHEMA },
  { uri: APP_CONFIG_SCHEMA.$id, fileMatch: ['**/foxwarm-config.yaml'], schema: APP_CONFIG_SCHEMA },
  { uri: hostedAppSchema.$id, fileMatch: ['**/foxwarm-hosted-config.yaml'], schema: hostedAppSchema },
  { uri: TOOL_AUTHORIZATION_POLICY_SCHEMA.$id, fileMatch: ['**/foxwarm-tool-authorization.yaml'], schema: TOOL_AUTHORIZATION_POLICY_SCHEMA },
  { uri: AGENT_RULES_SCHEMA.$id, fileMatch: ['**/foxwarm-agent-rules.yaml'], schema: AGENT_RULES_SCHEMA },
]
