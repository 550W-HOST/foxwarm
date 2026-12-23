import { createContext } from 'react'
import type { ToolCallIds } from '../toolCallActivity'

// Undefined preserves compatibility with backends predating per-call activity.
export const ToolCallActivityContext = createContext<ToolCallIds | undefined>(undefined)
