import { useMemo } from 'react'
import type { Announcements, ScreenReaderInstructions } from '@dnd-kit/core'
import { useI18n } from '../i18n/react'

/** dnd-kit's screen reader instructions and live announcements in the WebUI language. */
export function useDragAccessibility(): { screenReaderInstructions: ScreenReaderInstructions; announcements: Announcements } {
  const { t, locale } = useI18n()
  return useMemo(() => ({
    screenReaderInstructions: { draggable: t('workbench.drag.instructions') },
    announcements: {
      onDragStart: ({ active }) => t('workbench.drag.start', { item: String(active.id) }),
      onDragOver: ({ active, over }) => over
        ? t('workbench.drag.over', { item: String(active.id), target: String(over.id) })
        : t('workbench.drag.notOver', { item: String(active.id) }),
      onDragEnd: ({ active, over }) => over
        ? t('workbench.drag.droppedOver', { item: String(active.id), target: String(over.id) })
        : t('workbench.drag.dropped', { item: String(active.id) }),
      onDragCancel: ({ active }) => t('workbench.drag.cancelled', { item: String(active.id) }),
    },
  }), [t, locale])
}
