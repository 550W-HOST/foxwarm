import { buildAgentCreationBody, type AgentCreationRequest } from './agentCreation'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'

/** The Agent exists, but a later step of its creation failed. Creating it again can't succeed. */
export class AgentPartlyCreatedError extends Error {
  constructor(readonly agentId: string, message: string) { super(message) }
}

/** Creates an Agent and returns its main Session's ID. */
export async function createAgent(request: AgentCreationRequest): Promise<string> {
  const response = await fetch(`${API_BASE_PATH}/agents`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(buildAgentCreationBody(request)),
  })
  const payload = await response.json().catch(() => ({}))
  if (payload.agentCreated === true) throw new AgentPartlyCreatedError(request.agentId, payload.error || t('agentCreation.error.createAgent'))
  if (!response.ok || typeof payload.sessionId !== 'string') throw new Error(payload.error || t('agentCreation.error.createAgent'))
  return payload.sessionId
}
