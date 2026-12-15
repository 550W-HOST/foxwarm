import * as storage from './storage.js';

export const eligible = (url) => /^https?:\/\//i.test(url || '');
// The effective sharing of a tab and the rule it comes from: tab, site, window or the Off
// default. `ignoreTab` gives what clearing the tab's own rule would leave.
export function explainPermission(tab, perms, { ignoreTab = false } = {}) {
  if (!eligible(tab.url)) return { level: 'off', source: 'unsupported' };
  const url = new URL(tab.url),
    direct = !ignoreTab && perms.tabs[tab.id];
  if (direct && (direct.level === 'off' || direct.origin === url.origin))
    return { level: direct.level, source: 'tab' };
  const parts = url.hostname.split('.');
  for (let i = 0; i < Math.max(1, parts.length - 1); i++) {
    const site = parts.slice(i).join('.');
    if (perms.sites[site]) return { level: perms.sites[site], source: 'site', site };
  }
  const windowLevel = perms.windows[tab.windowId];
  return windowLevel ? { level: windowLevel, source: 'window' } : { level: 'off', source: 'default' };
}
export const permissionForTab = (tab, perms) => explainPermission(tab, perms).level;
export async function resolvePermission(tabId) {
  const perms = await storage.getPermissions();
  return permissionForTab(await chrome.tabs.get(tabId), perms);
}
export async function windowPermission(windowId) {
  await chrome.windows.get(windowId);
  return (await storage.getPermissions()).windows[windowId] || 'off';
}

const pending = new Map();
const firefox = !!chrome.runtime.getBrowserInfo;
function updateBadge() {
  if (firefox)
    chrome.action.setBadgeText({ text: pending.size ? String(pending.size) : '' }).catch(() => {});
}
updateBadge();
function notify() {
  updateBadge();
  chrome.runtime.sendMessage({ type: 'confirmations_changed' }).catch(() => {});
}
function finish(id, approved) {
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  clearTimeout(entry.timer);
  entry.signal?.removeEventListener('abort', entry.abort);
  if (!firefox) chrome.notifications.clear(id).catch(() => {});
  entry.resolve(approved);
  notify();
}
export function cancelConfirmations(predicate = () => true) {
  for (const [id, entry] of pending) if (predicate(entry)) finish(id, false);
}
export function requestConfirmation(info, validate, signal, timeoutMs) {
  signal.throwIfAborted();
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    const abort = () => finish(requestId, false);
    const timer = setTimeout(abort, Math.max(1, timeoutMs));
    pending.set(requestId, {
      ...info,
      validate,
      signal,
      resolve,
      timer,
      abort,
      createdAt: Date.now(),
    });
    signal.addEventListener('abort', abort, { once: true });
    if (!firefox) {
      chrome.notifications
        .create(requestId, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title: `${info.agentName || 'Agent'}: ${info.toolName}`,
          message: `${info.sessionId || 'Session'}\n${info.title || ''}\n${info.url || `Window ${info.windowId}`}\nOpen Foxwarm Browser Node to review.`,
          requireInteraction: true,
        })
        .catch(() => {});
    }
    notify();
  });
}
export async function respondToConfirmation(requestId, approved) {
  const entry = pending.get(requestId);
  if (!entry) return false;
  let valid = false;
  if (approved && !entry.signal.aborted) {
    try {
      await entry.validate();
      valid = true;
    } catch {
      /* stale request */
    }
  }
  if (pending.get(requestId) !== entry || entry.signal.aborted) return false;
  finish(requestId, valid);
  return valid;
}
export function getPendingConfirmations() {
  return [...pending].map(([requestId, entry]) => {
    const { toolName, args, tabId, windowId, title, url, sessionId, agentName, createdAt } = entry;
    return {
      requestId,
      toolName,
      args,
      tabId,
      windowId,
      title,
      url,
      sessionId,
      agentName,
      createdAt,
    };
  });
}
if (!firefox) {
  chrome.notifications.onClicked.addListener((id) => {
    if (pending.has(id)) chrome.action.openPopup?.().catch(() => {});
  });
  chrome.notifications.onClosed.addListener((id, byUser) => {
    if (byUser) finish(id, false);
  });
}
