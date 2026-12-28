// The interface text the Desktop package qualifications look for. WebUI text comes from the
// English catalogs, so a reworded label follows by itself and a renamed key fails at once.
// scripts/test/desktop-ui.test.mjs checks all of it, and the scripts' selectors, on every push.
import login from '../../packages/webui/src/i18n/en/login.ts'
import setup from '../../packages/webui/src/i18n/en/setup.ts'
import sidebar from '../../packages/webui/src/i18n/en/sidebar.ts'

const catalogs = { ...login, ...setup, ...sidebar }
export const webUiKeys = {
  connectModel: 'setup.firstRun.title',
  editYamlInstead: 'setup.firstRun.editYamlInstead',
  yamlEditor: 'setup.models.yamlEditor',
  saveAndContinue: 'setup.models.saveAndContinue',
  openSettings: 'sidebar.settings.openMenu',
  signInAgain: 'login.again',
}
export const webUi = Object.fromEntries(Object.entries(webUiKeys).map(([name, key]) => {
  if (typeof catalogs[key] !== 'string') throw new Error(`The WebUI catalog has no text for ${key}`)
  return [name, catalogs[key]]
}))

// The native shells have no catalog.
export const macShell = {
  starting: 'Starting Foxwarm…',
  quit: 'Quit Foxwarm',
}
export const windowsShell = {
  trayOpen: 'Open',
  traySwitchInstance: 'Switch instance…',
  trayDesktopControl: 'Desktop control',
  trayEntireDesktop: 'Entire desktop',
  trayExit: 'Exit',
}
