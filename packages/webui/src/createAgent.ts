import { buildAgentCreationBody, type AgentCreationRequest } from './agentCreation'
import { prefillComposer } from './composerSubmissions'
import { API_BASE_PATH } from './config'
import { t } from './i18n/core'
import { markPreparedMessage } from './preparedMessage'

/** The Agent exists, but a later step of its creation failed. Creating it again can't succeed. */
export class AgentPartlyCreatedError extends Error {
  constructor(readonly agentId: string, message: string, readonly step?: 'timer') { super(message) }
}

/** Nothing was created: an Agent has this ID, or a deleted one had it and its history still does. */
export class AgentIdTakenError extends Error {
  constructor() { super(t('agentCreation.error.agentIdTaken')) }
}

/** The request may have been carried out, but no answer says so. */
export class AgentCreationUnknownError extends Error {
  constructor() { super(t('agentCreation.error.unknownResult')) }
}

/** Creates an Agent, then its timer and first message, and returns its main Session's ID. */
export async function createAgent(request: AgentCreationRequest): Promise<string> {
  const response = await fetch(`${API_BASE_PATH}/agents`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(buildAgentCreationBody(request)),
  }).catch(() => { throw new AgentCreationUnknownError() })
  // Main answers in JSON; anything else came from something in between.
  const payload = await response.json().catch(() => { throw new AgentCreationUnknownError() })
  if (payload.agentCreated === true) throw new AgentPartlyCreatedError(request.agentId, payload.error || t('agentCreation.error.createAgent'))
  if (payload.code === 'AGENT_ID_TAKEN') throw new AgentIdTakenError()
  // A server error may come from in between too, after Main has done its part.
  if (response.status >= 500) throw new AgentCreationUnknownError()
  if (!response.ok || typeof payload.sessionId !== 'string') throw new Error(payload.error || t('agentCreation.error.createAgent'))
  if (request.firstMessage) {
    prefillComposer(payload.sessionId, request.firstMessage)
    markPreparedMessage(payload.sessionId)
  }
  if (request.timer) {
    const timer = await fetch(`${API_BASE_PATH}/timers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: payload.sessionId, ...request.timer }),
    }).catch(() => null)
    if (!timer?.ok) throw new AgentPartlyCreatedError(request.agentId, (await timer?.json().catch(() => null))?.error || t('agentCreation.error.createTimer'), 'timer')
  }
  return payload.sessionId
}

/**
 * `createAgent`, then reads the page's lists again, also after a failure: an Agent whose creation
 * stopped halfway is in them all the same. Lists that can't be read don't change the outcome.
 */
export async function createAgentAndRefresh(request: AgentCreationRequest, lists: () => Promise<unknown>[]): Promise<string> {
  try { return await createAgent(request) } finally { await Promise.allSettled(lists()) }
}
