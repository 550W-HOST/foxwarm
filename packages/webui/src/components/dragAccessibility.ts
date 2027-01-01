import { useMemo } from 'react'
import type { Active, Announcements, Over, ScreenReaderInstructions } from '@dnd-kit/core'
import { slippedClick } from '../dragPress'
import { useI18n } from '../i18n/react'
import type { MessageKey } from '../i18n/core'

type Translate = ReturnType<typeof useI18n>['t']

const EDGE_KEYS = {
  left: 'workbench.drag.target.left',
  right: 'workbench.drag.target.right',
  top: 'workbench.drag.target.top',
  bottom: 'workbench.drag.target.bottom',
} as const satisfies Record<string, MessageKey>

/** What is being moved, as a listener hears it: a Session's or tab's name, never an internal key. */
function itemName(active: Active, t: Translate): string {
  const data = active.data.current
  if (typeof data?.label === 'string' && data.label) return t('workbench.drag.named', { name: data.label })
  return data?.type === 'pane' ? t('workbench.drag.pane') : t('workbench.drag.item')
}

/** Where it would land, by the kind of drop area and its name where it has one. */
function targetName(over: Over, t: Translate): string {
  const data = over.data.current
  switch (data?.type) {
    case 'sidebar-session-child': return t('workbench.drag.target.child', { name: String(data.label ?? '') })
    case 'tab-row': return t('workbench.drag.target.tabs')
    case 'pane-center': return t('workbench.drag.target.pane')
    case 'pane-edge': return t(EDGE_KEYS[data.edge as keyof typeof EDGE_KEYS] ?? 'workbench.drag.target.pane')
    default: return t('workbench.drag.target.area')
  }
}

/** dnd-kit's screen reader instructions and live announcements in the WebUI language. */
export function useDragAccessibility(): { screenReaderInstructions: ScreenReaderInstructions; announcements: Announcements } {
  const { t, locale } = useI18n()
  return useMemo(() => ({
    screenReaderInstructions: { draggable: t('workbench.drag.instructions') },
    announcements: {
      onDragStart: ({ active }) => t('workbench.drag.start', { item: itemName(active, t) }),
      onDragOver: ({ active, over }) => over
        ? t('workbench.drag.over', { item: itemName(active, t), target: targetName(over, t) })
        : t('workbench.drag.notOver', { item: itemName(active, t) }),
      onDragEnd: ({ active, over }) => slippedClick(active)
        ? t('workbench.drag.cancelled', { item: itemName(active, t) })
        : over
          ? t('workbench.drag.droppedOver', { item: itemName(active, t), target: targetName(over, t) })
          : t('workbench.drag.dropped', { item: itemName(active, t) }),
      onDragCancel: ({ active }) => t('workbench.drag.cancelled', { item: itemName(active, t) }),
    },
  }), [t, locale])
}
