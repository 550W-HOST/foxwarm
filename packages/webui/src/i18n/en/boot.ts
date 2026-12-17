// The startup and recovery screen (src/boot.ts, build/bootHtml.ts), including the new-version notice. The inline boot script imports these two area files directly, so keep them plain strings without plurals.
export default {
  'boot.loading': 'Loading Foxwarm',
  'boot.openingSpace': 'Opening your space…',
  'boot.failedTitle': 'Foxwarm couldn’t load',
  'boot.updateTitle': 'A new version is available',
  'boot.partialTitle': 'Some features couldn’t load',
  'boot.reloadBlocked': 'Finish sending or save your draft before reloading.',
  'boot.retry': 'Reload to try again.',
  'boot.keepWorking': 'You can keep working, or reload to try again.',
  'boot.reload': 'Reload',
  'boot.dismiss': 'Dismiss',
  'boot.errorDetails': 'Error details',
  'boot.unexpectedError': 'An unexpected startup error occurred.',
  'boot.moduleFailed': 'Could not load application module: {url}',
  'boot.resourceFailed': 'Could not load application resource: {url}',
  'boot.confirmReload': 'Reload Foxwarm? Save any unsaved edits first.',
} as const
