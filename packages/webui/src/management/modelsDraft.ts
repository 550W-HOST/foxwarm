import { t } from '../i18n/core'

// The page has one Models document. Only its owning tab ID leaves SetupView.
let dirtyOwner: string | undefined

function beforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = ''
}

export function protectModelsDraft(owner: string) {
  dirtyOwner = owner
  window.addEventListener('beforeunload', beforeUnload)
  return releaseModelsDraft
}

export function releaseModelsDraft() {
  dirtyOwner = undefined
  window.removeEventListener('beforeunload', beforeUnload)
}

/** An omitted list means the action replaces the document or the whole settings surface. */
export function confirmDiscardModels(closingTabs?: readonly string[]) {
  if (!dirtyOwner || (closingTabs && !closingTabs.includes(dirtyOwner))) return true
  return window.confirm(t('setup.models.discard'))
}
