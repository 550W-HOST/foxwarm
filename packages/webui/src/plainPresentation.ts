import { createContext, useContext } from 'react'

/**
 * Simple mode's plain presentation of work in progress: Activities read as plain steps, and the
 * live status says what is happening without reasoning headings, tool names or decorative
 * captions. Provided by SimpleApp around its conversation and background-work views; everything
 * else keeps the full presentation.
 */
export const PlainPresentationContext = createContext(false)

export const usePlainPresentation = () => useContext(PlainPresentationContext)
