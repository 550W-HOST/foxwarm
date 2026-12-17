// Whether this origin is a Foxwarm Cloud space. The sign-in page learns it from the published
// account sign-in (or an arriving grant) and remembers it, so the next sign-in page and the startup
// screen can wear the Cloud's look from their first paint. File mode never sets it.
const CLOUD_SPACE_STORAGE_KEY = 'foxwarm_cloud_space_v1'

export function isCloudSpace(): boolean {
  try {
    return localStorage.getItem(CLOUD_SPACE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function rememberCloudSpace(cloud: boolean): void {
  try {
    if (cloud) localStorage.setItem(CLOUD_SPACE_STORAGE_KEY, '1')
    else localStorage.removeItem(CLOUD_SPACE_STORAGE_KEY)
  } catch {
    /* Without storage, each page finds out again. */
  }
}
