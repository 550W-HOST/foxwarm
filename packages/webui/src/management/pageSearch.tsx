import { isMember } from '../memberAccess'
// Global search's pages (D-webui-global-search): the page catalog this place offers and how to
// open an entry. The workbench builds it inside the Management runtime from the navigation's own
// availability; Simple mode builds it from its Settings sections.
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { buildPageCatalog, type ManagementFocusTarget, type PageEntry } from '../pageCatalog'
import { useI18n } from '../i18n/react'
import { useWebUiMode } from '../webUiMode'
import { usePlatformUsageSnapshot, writeModelsSource } from '../platformUsage'
import { ManagementOffers, managementAvailability, useOfferedSections, type ManagementAvailability } from './offered'
import { useManagementNavigationDemand, useManagementNavigator } from './ManagementRuntime'
import { SIMPLE_SECTION_IDS, type ManagementSection } from './sections'

export interface PageCatalogValue {
  /** Every page offered here, in catalog order. */
  pages: readonly PageEntry[]
  open: (page: PageEntry) => void
  /** A search place says while it lists pages, so the workbench reads the navigation's data meanwhile. */
  demand?: (id: string, active: boolean) => void
  /** A `/setup/status` answer the search read anyway: which settings exist here (Simple mode). */
  noteStatus?: (status: Parameters<typeof managementAvailability>[0]) => void
}

export const PageCatalog = createContext<PageCatalogValue | null>(null)

/** The pages offered here, or null where search lists none (a popped-out Search tab). */
export function usePageCatalog(active: boolean): PageCatalogValue | null {
  const catalog = useContext(PageCatalog)
  const id = useId()
  const demand = catalog?.demand
  useEffect(() => {
    if (!demand || !active) return
    demand(id, true)
    return () => demand(id, false)
  }, [demand, id, active])
  return catalog
}

/**
 * The workbench's pages: the sections its Management navigation lists, the settings inside them
 * whose controls exist here, the Search tab and Code. Sections open through `navigate`, as a
 * navigation row does. Must sit inside `ManagementRuntimeProvider`.
 */
export function WorkbenchPageCatalog({ availability, search, code, navigate, onOpenSearch, onOpenCode, children }: {
  availability?: ManagementAvailability
  search: boolean
  /** Code's folder as the row shows it, when Code can open. */
  code?: string | null
  navigate: (section: ManagementSection) => void
  onOpenSearch: () => void
  onOpenCode: () => void
  children: ReactNode
}) {
  const { locale } = useI18n()
  const { timeZone, switchable } = useWebUiMode()
  const [demands, setDemands] = useState<ReadonlySet<string>>(() => new Set())
  const demand = useCallback((id: string, active: boolean) => setDemands(current => {
    if (current.has(id) === active) return current
    const next = new Set(current)
    if (active) next.add(id); else next.delete(id)
    return next
  }), [])
  // Members, Webhooks and the platform anchor depend on answers the open navigation reads.
  useManagementNavigationDemand('global-search', demands.size > 0)
  const sections = useOfferedSections(null, availability, false)
  const { platform } = useContext(ManagementOffers)
  const openSection = useManagementNavigator(navigate)
  const pages = useMemo(() => buildPageCatalog({
    sections, weixin: availability?.weixin, exportAgents: availability?.transfers?.export, importAgents: availability?.transfers?.import,
    platform: !!platform, timeZone: !!timeZone, switchable, search, code: isMember() ? null : code,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [sections, availability, platform, timeZone, switchable, search, code, locale])
  const open = useCallback((page: PageEntry) => {
    if (page.kind === 'search') onOpenSearch()
    else if (page.kind === 'code') onOpenCode()
    else openSection(page)
  }, [onOpenSearch, onOpenCode, openSection])
  const value = useMemo(() => ({ pages, open, demand }), [pages, open, demand])
  return <PageCatalog.Provider value={value}>{children}</PageCatalog.Provider>
}

/** Simple mode's pages: its Settings sections and the settings inside them, opened in Settings. */
export function useSimplePageCatalog(openSettings: (section: ManagementSection, focus?: ManagementFocusTarget) => void): PageCatalogValue {
  const { locale } = useI18n()
  const { timeZone, switchable } = useWebUiMode()
  const platform = usePlatformUsageSnapshot()
  const [weixin, setWeixin] = useState<boolean>()
  const noteStatus = useCallback((status: Parameters<typeof managementAvailability>[0]) => setWeixin(managementAvailability(status).weixin), [])
  const pages = useMemo(() => buildPageCatalog({ simple: true, sections: isMember() ? [] : SIMPLE_SECTION_IDS, platform: !!platform, timeZone: !!timeZone, switchable, weixin }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [platform, timeZone, switchable, weixin, locale])
  const open = useCallback((page: PageEntry) => {
    if (page.kind !== 'section' && page.kind !== 'anchor') return
    if (page.kind === 'anchor' && page.models && platform !== null) writeModelsSource(page.models)
    openSettings(page.section, page.kind === 'anchor' ? page.focus : undefined)
  }, [openSettings, platform])
  return useMemo(() => ({ pages, open, noteStatus }), [pages, open, noteStatus])
}
