import { useMemo, useRef, useState, type ComponentProps } from 'react'
import Chat from './Chat'

type ChatProps = ComponentProps<typeof Chat>
type Handler = (...args: unknown[]) => unknown

/**
 * Chat inside the App, which renders for every change of any Session. Handlers written inline
 * there reach Chat as functions that stay the same and call the latest one, so Chat renders only
 * when a value it shows changes. What it looks up while rendering changes with `sessionNames`
 * and `nodeTargets`.
 */
export default function WorkbenchChat({ sessionNames, nodeTargets, ...props }: ChatProps & { sessionNames: unknown; nodeTargets: unknown }) {
  const latest = useRef(props)
  latest.current = props
  const [stable] = useState(() => new Map<string, Handler>())
  const handlers = <T extends object>(source: T, group?: keyof ChatProps): T => Object.fromEntries(Object.entries(source).map(([name, value]) => {
    if (typeof value !== 'function') return [name, value]
    const key = `${group ?? ''}.${name}`
    if (!stable.has(key)) stable.set(key, (...args) => {
      const owner = (group ? latest.current[group] : latest.current) as Record<string, Handler | undefined> | undefined
      return owner?.[name]?.(...args)
    })
    return [name, stable.get(key)]
  })) as T
  // A handler that comes or goes is a change: Chat shows its control only while it is there.
  const offered = (source: object | undefined) => source && Object.entries(source).filter(([, value]) => value).map(([name]) => name).join()
  const { briefActions, nodeLaunch, sessionPanel, resolveSessionName, ...rest } = props
  return <Chat {...handlers(rest)}
    briefActions={useMemo(() => briefActions && handlers(briefActions, 'briefActions'), [offered(briefActions)])}
    nodeLaunch={useMemo(() => nodeLaunch && handlers(nodeLaunch, 'nodeLaunch'), [offered(nodeLaunch), nodeTargets])}
    sessionPanel={useMemo(() => sessionPanel && handlers(sessionPanel, 'sessionPanel'), [offered(sessionPanel), sessionNames])}
    resolveSessionName={useMemo(() => resolveSessionName && (id => latest.current.resolveSessionName?.(id)), [!resolveSessionName, sessionNames])} />
}
