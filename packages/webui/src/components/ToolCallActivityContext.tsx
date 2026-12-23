import { createContext } from 'react'
import type { RunningToolCalls } from '../toolCallActivity'

// Undefined preserves compatibility with backends predating per-call activity.
export const ToolCallActivityContext = createContext<RunningToolCalls | undefined>(undefined)
