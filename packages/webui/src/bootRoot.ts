// What the last standalone start in this browser resolved to. The inline startup step reads it
// to preload only the chunks that start is likely to need again; nothing else depends on it.
export const BOOT_ROOT_STORAGE_KEY = 'foxwarm_boot_root_v1'

export type BootRoot = 'workbench' | 'simple' | 'identity'

export function rememberBootRoot(root: BootRoot): void {
  try { localStorage.setItem(BOOT_ROOT_STORAGE_KEY, root) } catch { /* storage unavailable */ }
}

export function rememberedBootRoot(): BootRoot | null {
  try {
    const value = localStorage.getItem(BOOT_ROOT_STORAGE_KEY)
    return value === 'workbench' || value === 'simple' || value === 'identity' ? value : null
  } catch { return null }
}
