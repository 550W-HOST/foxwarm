// The Foxwarm brand theme (fox orange on warm neutrals) for the Cloud's front doors: the account
// pages and a hosted space's sign-in page. Light or dark follows the system, never a theme stored in
// the browser. Properties are set through CSSOM, which the account origin's policy allows.
import { THEME_FOXWARM } from './builtins/foxwarm'
import { themeVariantCssVariables } from './manifest'

let worn = false
let listening = false

function apply() {
  if (!worn) return
  try {
    const mode = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    const root = document.documentElement
    for (const [name, value] of Object.entries(themeVariantCssVariables(THEME_FOXWARM.variants[mode]))) root.style.setProperty(name, value)
    root.style.colorScheme = mode
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_FOXWARM.variants[mode].colors.canvas)
  } catch {
    /* The stylesheet's colors stay. */
  }
}

/** Applies the brand theme now and keeps it through system color-scheme changes. */
export function wearBrandTheme(): void {
  worn = true
  apply()
  if (listening) return
  listening = true
  // Registered after any theme runtime on the page, so the brand stays on top of its refreshes.
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', apply)
  window.addEventListener('storage', apply)
}

/** Stops following the system for the brand; the caller applies the page's own theme. */
export function takeOffBrandTheme(): void {
  worn = false
}
