import { createContext } from 'react'

/** The timer or webhook that started a turn. A `once` timer no longer exists. */
export type AutomationTrigger = { kind: 'timer' | 'webhook'; id: string; text: string; once?: boolean }

/** Opens a timer or webhook in Management; null where there is no Management. */
export const AutomationLinkContext = createContext<((source: Pick<AutomationTrigger, 'kind' | 'id'>) => void) | null>(null)
