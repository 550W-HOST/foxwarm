import { createContext, useContext } from 'react'

/**
 * Simple mode's plain presentation of work in progress: Activities read as plain steps, and the
 * live status says what is happening without reasoning headings, tool names or decorative
 * captions. Provided by SimpleApp around its conversation and background-work views; everything
 * else keeps the full presentation.
 */
export const PlainPresentationContext = createContext(false)

export const usePlainPresentation = () => useContext(PlainPresentationContext)

/**
 * A background-work view: the messages exchanged with the topic (`parentSessionId`) show as the
 * brief it got and the result or updates it sent back, and its steps start open unless it is done.
 */
export interface ChildViewPresentation { parentSessionId: string | null; activitiesExpanded: boolean }
export const ChildViewContext = createContext<ChildViewPresentation | null>(null)
export const useChildView = () => useContext(ChildViewContext)
