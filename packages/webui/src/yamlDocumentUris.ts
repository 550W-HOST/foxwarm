// Document URIs of the configuration YAML editors. The file name selects the schema in the YAML
// language server (yamlConfigSchemas.ts); kept apart from the schemas so screens that only name a
// document don't load them.
export const HOSTED_MODELS_YAML_MODEL_URI = 'inmemory://foxwarm/setup/foxwarm-hosted-models.yaml'
export const MODELS_YAML_MODEL_URI = 'inmemory://foxwarm/setup/foxwarm-models.yaml'
export const APP_CONFIG_YAML_MODEL_URI = 'inmemory://foxwarm/setup/foxwarm-config.yaml'
export const HOSTED_APP_CONFIG_YAML_MODEL_URI = 'inmemory://foxwarm/setup/foxwarm-hosted-config.yaml'
export const TOOL_AUTHORIZATION_YAML_MODEL_URI = 'inmemory://foxwarm/setup/foxwarm-tool-authorization.yaml'

/** One editor document per Agent, so switching Agents never shares undo history or diagnostics. */
export const agentRulesYamlModelUri = (agentId: string) => `inmemory://foxwarm/system/agents/${encodeURIComponent(agentId)}/foxwarm-agent-rules.yaml`
