import { FoxSpinner } from './FoxLoaders'
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type ReactNode, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { WorkbenchTabHeaderProvider } from './WorkbenchTabHeader'
import WorkbenchTabErrorBoundary from './WorkbenchTabErrorBoundary'
import { PaneDropTargets, WorkbenchPaneToolbar, type WorkbenchPaneProps } from './WorkbenchPane'
import { useWorkbenchTabMenu } from './useWorkbenchTabMenu'
import { ContentBeforeResizeContext, type ContentResizeOwner } from '../contentResize'
import type { WorkbenchTab } from '../workbench/types'
import { isWorkbenchPaneDragBlankTarget } from './WorkbenchPaneDragArea'
import { isHistoryButton } from '../workbenchShortcuts'

type PositionedHost = { element: HTMLElement; paneId: string; visible: boolean; onFocus: () => void; beforeResize: () => void }

function createContentPositions() {
  const slots = new Map<string, HTMLElement>()
  const hosts = new Map<string, PositionedHost>()
  let layer: HTMLElement | null = null
  let observer: ResizeObserver | null = null
  let frame = 0
  let focusCheckFrame = 0
  // A registration change since the last measurement: a slot, host or layer element, a
  // host's pane or its visibility.
  let registrationChanged = true

  const measure = () => {
    window.cancelAnimationFrame(frame)
    frame = 0
    registrationChanged = false
    // Fixed-layer and slot rectangles share the browser's current viewport coordinates.
    // Their origins can differ while a mobile visual viewport pans above a keyboard.
    const layerRect = layer?.getBoundingClientRect()
    // Read every slot before writing any host, including during continuous resizing.
    const positions = [...hosts.values()].map(host => {
      const slot = slots.get(host.paneId)
      const rect = layerRect && host.visible && slot?.isConnected ? slot.getBoundingClientRect() : null
      const paneRect = rect && slot ? slot.closest('[data-pane-id]')?.getBoundingClientRect() : null
      const hostRect = host.element.getBoundingClientRect()
      return { host, rect, hostRect, paneRect, radius: rect && slot ? getComputedStyle(slot).borderRadius : '' }
    })
    for (const { host, rect, hostRect } of positions) {
      // CSSOM serializes fractional sizes; compare actual layout, not decimal strings.
      if (rect && (hostRect.width !== rect.width || hostRect.height !== rect.height)) host.beforeResize()
    }
    for (const { host, rect, paneRect, radius } of positions) {
      const visible = !!rect && rect.width > 0 && rect.height > 0
      const style = host.element.style
      if (rect) {
        style.left = `${rect.left - layerRect!.left}px`
        style.top = `${rect.top - layerRect!.top}px`
        style.width = `${rect.width}px`
        style.height = `${rect.height}px`
        style.borderRadius = radius
        // Drop targets retain the whole pane rectangle, including its tab strip.
        const overlay = host.element.querySelector<HTMLElement>('[data-workbench-pane-drop-overlay]')
        if (overlay && paneRect) {
          overlay.style.left = `${paneRect.left - rect.left}px`
          overlay.style.top = `${paneRect.top - rect.top}px`
          overlay.style.width = `${paneRect.width}px`
          overlay.style.height = `${paneRect.height}px`
        }
      }
      const becameVisible = visible && style.visibility !== 'visible'
      style.visibility = visible ? 'visible' : 'hidden'
      style.pointerEvents = visible ? 'auto' : 'none'
      host.element.inert = !visible
      if (becameVisible) {
        try {
          host.element.querySelector('iframe')?.contentWindow?.dispatchEvent(new Event('resize'))
        } catch {
          // Development proxies may give Code a different origin.
        }
      }
    }
  }
  const schedule = () => {
    if (!frame) frame = window.requestAnimationFrame(measure)
  }

  return {
    measure,
    /** Synchronous positioning for a commit whose registrations or App layout changed. */
    measureChanged(layoutChanged: boolean) {
      if (registrationChanged || layoutChanged) measure()
    },
    registerLayer(element: HTMLElement | null) {
      if (element !== layer) registrationChanged = true
      layer = element
      schedule()
    },
    registerSlot(paneId: string, element: HTMLElement | null) {
      const previous = slots.get(paneId)
      if (previous === element) return
      registrationChanged = true
      if (previous) observer?.unobserve(previous)
      if (element) {
        slots.set(paneId, element)
        observer?.observe(element)
      } else slots.delete(paneId)
      schedule()
    },
    registerHost(tabId: string, host: PositionedHost | null) {
      const previous = hosts.get(tabId)
      if (host) hosts.set(tabId, host)
      else hosts.delete(tabId)
      // Hosts re-register on every commit to refresh their callbacks. Any other geometry
      // change of that commit is still positioned in the next frame.
      if (!host || !previous || previous.element !== host.element || previous.paneId !== host.paneId || previous.visible !== host.visible) registrationChanged = true
      schedule()
    },
    start() {
      observer = new ResizeObserver(schedule)
      for (const slot of slots.values()) observer.observe(slot)
      window.addEventListener('resize', schedule)
      document.addEventListener('scroll', schedule, true)
      window.visualViewport?.addEventListener('resize', schedule)
      window.visualViewport?.addEventListener('scroll', schedule)
      // Focus entering an iframe does not bubble through its outer content host.
      const focusFrame = () => {
        window.cancelAnimationFrame(focusCheckFrame)
        // Firefox updates activeElement after blur dispatch, unlike Chromium.
        focusCheckFrame = window.requestAnimationFrame(() => {
          focusCheckFrame = 0
          for (const host of hosts.values()) {
            if (host.visible && !host.element.inert && host.element.contains(document.activeElement)) host.onFocus()
          }
        })
      }
      window.addEventListener('blur', focusFrame)
      return () => {
        window.cancelAnimationFrame(focusCheckFrame)
        focusCheckFrame = 0
        window.cancelAnimationFrame(frame)
        frame = 0
        observer?.disconnect()
        observer = null
        window.removeEventListener('resize', schedule)
        document.removeEventListener('scroll', schedule, true)
        window.visualViewport?.removeEventListener('resize', schedule)
        window.visualViewport?.removeEventListener('scroll', schedule)
        window.removeEventListener('blur', focusFrame)
      }
    },
  }
}

const ContentPositions = createContext<ReturnType<typeof createContentPositions> | null>(null)

/**
 * `layout` is App state that places slots (pane tree, sidebar, mobile shell); a changed value
 * repositions in its commit. Other geometry changes arrive through the observers.
 */
export function WorkbenchContentProvider({ layout, children }: { layout?: unknown; children: ReactNode }) {
  const positions = useMemo(createContentPositions, [])
  useLayoutEffect(() => positions.start(), [positions])
  const layoutRef = useRef(layout)
  // Slot refs may be replaced by split/normalization in this same commit. Position
  // before paint, without treating that temporary absence as a tab lifecycle event.
  // Commits that change neither registrations nor layout skip the synchronous reads.
  useLayoutEffect(() => {
    const layoutChanged = layoutRef.current !== layout
    layoutRef.current = layout
    positions.measureChanged(layoutChanged)
  })
  return <ContentPositions.Provider value={positions}>{children}</ContentPositions.Provider>
}

export function WorkbenchContentSlot({ paneId, soleTab, tabType }: { paneId: string; soleTab: boolean; tabType?: WorkbenchTab['type'] }) {
  const positions = useContext(ContentPositions)!
  const setRef = useCallback((element: HTMLDivElement | null) => positions.registerSlot(paneId, element), [positions, paneId])
  return <div ref={setRef} className="foxwarm-workbench-content-slot h-full min-h-0 w-full"
    data-workbench-content-slot={paneId} data-workbench-sole-content={soleTab || undefined}
    data-foxwarm-vscode-web-slot={tabType === 'vscode' ? 'true' : undefined} />
}

export function WorkbenchContentLayer({ children }: { children: ReactNode }) {
  const positions = useContext(ContentPositions)!
  const setRef = useCallback((element: HTMLDivElement | null) => positions.registerLayer(element), [positions])
  return createPortal(<div ref={setRef} className="pointer-events-none fixed inset-0 z-30" data-workbench-content-layer>{children}</div>, document.body)
}

type ContentHostProps = Pick<WorkbenchPaneProps,
  'paneId' | 'focused' | 'collapseDirection' | 'tabs' | 'dragEnabled' | 'hideTabStrip' | 'showPaneControls' | 'multiPane' |
  'onFocusPane' | 'onSetCollapsed' | 'getMergeTargets' | 'onMergePane' | 'onCloseTab' | 'onKeepTab' | 'onMoveTabToNewWindow' |
  'canMoveTabToNewWindow' | 'onCloseOtherTabs' | 'onCloseAllTabs'> & {
  tab: WorkbenchTab
  visible: boolean
  canClose?: boolean
  navigationPending?: {sessionId:string;title:string;showLoader:boolean} | null
  renderContent: () => ReactNode
}

export interface WorkbenchContentActivationValue {
  /** A pointer press inside the tab's content, with its mouse button. */
  notePress: (button: number) => void
  /** A press or focus inside the tab's content: activates its pane like the host's own handlers. */
  activate: (target: HTMLElement) => void
}
const WorkbenchContentActivation = createContext<WorkbenchContentActivationValue | null>(null)
export const useWorkbenchContentActivation = () => useContext(WorkbenchContentActivation)

function RenderedTabContent({ renderContent }: { renderContent: () => ReactNode }) {
  return <>{renderContent()}</>
}

export default function WorkbenchContentHost(props: ContentHostProps) {
  const { tab, paneId, visible, tabs, dragEnabled = true, hideTabStrip, renderContent, onFocusPane, onCloseTab } = props
  const positions = useContext(ContentPositions)!
  const elementRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (bodyRef.current) bodyRef.current.inert = !!props.navigationPending }, [props.navigationPending])
  useLayoutEffect(() => {
    if (!visible || tab.type !== 'chat' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const animation = elementRef.current?.animate([{opacity:0.86},{opacity:1}], {duration:130,easing:'ease-out'})
    return () => animation?.cancel()
  }, [tab.id, tab.type, visible])
  const contentResize = useMemo<ContentResizeOwner>(() => ({
    beforeResize: null,
    // Geometry publishes visibility only after assigning the actual slot size.
    isLayoutReady: () => elementRef.current?.style.visibility === 'visible',
  }), [])
  const handleOverlayMount = useCallback((element: HTMLDivElement | null) => {
    if (element) positions.measure()
  }, [positions])
  const { openContextMenu, openMenuAtElement, menuTabId, menu } = useWorkbenchTabMenu(props)
  const header = visible && hideTabStrip && props.showPaneControls !== false && tabs.length === 1 ? {
    tab, paneId, dragEnabled, canMovePane: props.multiPane, onCloseTab, onKeepTab: props.onKeepTab, openContextMenu, openMenuAtElement, menuOpen: menuTabId === tab.id,
    paneControls: <WorkbenchPaneToolbar paneId={paneId} collapsed={false}
      verticalRail={props.collapseDirection === 'row'} multiPane={props.multiPane} tabCount={tabs.length}
      onSetCollapsed={props.onSetCollapsed} getMergeTargets={props.getMergeTargets} onMergePane={props.onMergePane}
      onCloseAllTabs={props.onCloseAllTabs} />,
  } : null

  useLayoutEffect(() => {
    if (elementRef.current) positions.registerHost(tab.id, {
      element: elementRef.current,
      paneId,
      visible,
      onFocus: () => { if (!props.focused) onFocusPane(paneId) },
      beforeResize: () => contentResize.beforeResize?.(),
    })
  })
  useLayoutEffect(() => () => positions.registerHost(tab.id, null), [positions, tab.id])
  // A press with the mouse's back or forward button, and the focus it moves, doesn't activate the
  // pane: that would add the pane's route before the history step and drop the forward entries.
  const historyPress = useRef(false)
  const notePress = (event: { button: number }) => {
    if (!isHistoryButton(event.button)) return
    historyPress.current = true
    setTimeout(() => { historyPress.current = false })
  }
  // The layer is outside the pane DOM; focus and pointer activation are explicit.
  const activateFrom = (target: HTMLElement) => {
    if (historyPress.current) return
    // Pane/Close/menu controls own their navigation and must not queue an
    // activation that can reopen a pane immediately after collapsing it.
    if (isWorkbenchPaneDragBlankTarget(target) || target.closest('[data-workbench-pane-controls], [data-workbench-tab-close], [role="menu"]')) return
    onFocusPane(paneId)
  }
  const activate = (event: SyntheticEvent) => activateFrom(event.target as HTMLElement)
  // Content rendered here through a portal from elsewhere in the React tree (Management sections)
  // doesn't reach these React handlers; it reports native presses and focus through this context.
  const activationRef = useRef({ notePress, activateFrom })
  activationRef.current = { notePress, activateFrom }
  const activation = useMemo<WorkbenchContentActivationValue>(() => ({
    notePress: button => activationRef.current.notePress({ button }),
    activate: target => activationRef.current.activateFrom(target),
  }), [])
  return <WorkbenchContentActivation.Provider value={activation}><div ref={elementRef} className="absolute bg-fw-canvas"
    style={{ visibility: 'hidden', pointerEvents: 'none' }}
    data-workbench-content-tab={tab.id} data-workbench-content-pane={paneId}
    data-history-search-portal={tab.type === 'search' ? tab.id : undefined}
    onPointerDownCapture={event => { notePress(event); activate(event) }} onMouseDownCapture={notePress} onFocusCapture={activate}>
    <div ref={bodyRef} className="h-full min-h-0 overflow-hidden transition-opacity duration-150 motion-reduce:transition-none" style={{ opacity: props.navigationPending?.showLoader ? 0.65 : 1, borderRadius: 'inherit' }}>
      <ContentBeforeResizeContext.Provider value={contentResize}>
        <WorkbenchTabHeaderProvider value={header}>
          <WorkbenchTabErrorBoundary tabId={tab.id} tabTitle={tab.title} canClose={props.canClose !== false}
            onClose={() => onCloseTab(tab.id)}>
            <RenderedTabContent renderContent={renderContent} />
          </WorkbenchTabErrorBoundary>
        </WorkbenchTabHeaderProvider>
      </ContentBeforeResizeContext.Provider>
    </div>
    {visible && <PaneDropTargets paneId={paneId} onOverlayMount={handleOverlayMount} />}
    {props.navigationPending && <div data-pane-navigation-pending={props.navigationPending.sessionId} className="absolute inset-0 flex items-center justify-center" style={{borderRadius:'inherit'}}>
      {props.navigationPending.showLoader && <div role="status" className="inline-flex max-w-[80%] items-center gap-2 rounded-lg border border-fw-border bg-fw-surface px-3 py-2 text-sm text-fw-text shadow-sm"><FoxSpinner size={20}/><span className="truncate">Opening {props.navigationPending.title}</span></div>}
    </div>}
    {menu}
  </div></WorkbenchContentActivation.Provider>
}
