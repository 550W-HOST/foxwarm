import { getConnectionDraft, normalizeHost, saveConnectionDraft } from '../background/storage.js';

const $ = (selector) => document.querySelector(selector);
// Markup and attribute escaping: page titles and hostnames also land in quoted attributes.
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text) => String(text ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
async function send(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (result?.error) throw new Error(result.error);
  return result;
}
const firefox = !!chrome.runtime.getManifest().browser_specific_settings?.gecko;
const host = $('#host-input'),
  token = $('#token-input'),
  name = $('#name-input');
const isRunning = (state) =>
  !['disconnected', 'pair_rejected', 'protocol_incompatible'].includes(state.state);
let state = { state: 'disconnected' },
  connection = {};

// Save unsubmitted fields as they are typed; Firefox closes the popup on focus loss.
let draftWrite = Promise.resolve();
// A token typed while the address is a valid Main server belongs to that server. Changing the
// address to a different server clears it; a token typed before any valid address follows the
// address the user completes.
let tokenTarget = null;
const target = (value) => {
  try {
    return normalizeHost(value);
  } catch {
    return null;
  }
};
function saveDraft() {
  draftWrite = saveConnectionDraft({
    host: host.value,
    pairingToken: token.value,
    nodeName: name.value,
    tokenTarget,
  }).catch(() => {});
}
token.addEventListener('input', () => {
  tokenTarget = token.value ? target(host.value) : null;
  saveDraft();
});
host.addEventListener('input', () => {
  const next = target(host.value);
  if (tokenTarget && next && next !== tokenTarget) {
    token.value = '';
    tokenTarget = null;
  }
  saveDraft();
});
name.addEventListener('input', saveDraft);

const STATUS = {
  registered: ['Online', 'online'],
  disconnected: ['Stopped', 'off'],
  pair_pending: ['Awaiting approval', 'busy'],
  pair_approved: ['Approved', 'busy'],
  connecting: ['Connecting…', 'busy'],
  connected: ['Connecting…', 'busy'],
  reconnecting: ['Reconnecting…', 'busy'],
  protocol_incompatible: ['Update required', 'error'],
  pair_rejected: ['Rejected', 'error'],
};
const NOTICE = {
  reconnecting: ['Can’t reach Foxwarm. Retrying automatically.', ''],
  pair_rejected: ['Foxwarm rejected this pairing. Enter a new pairing token and connect again.', 'notice-error'],
  protocol_incompatible: ['This extension doesn’t match your Foxwarm version. Download Browser Node from Foxwarm again.', 'notice-error'],
};
function render() {
  const [label, tone] = STATUS[state.state] || STATUS.connecting;
  $('#status-badge').className = `status status-${tone}`;
  $('#status-text').textContent = label;
  const running = isRunning(state);
  host.disabled = token.disabled = name.disabled = running;
  $('#connection-form').hidden = running;
  $('#connection-summary').hidden = !running;
  $('#node-name-display').textContent = connection.nodeName || 'browser';
  $('#host-display').textContent = connection.host || '';
  $('#pairing-info').hidden = !state.pendingId;
  $('#approval-command').textContent = state.pendingId || '';
  const [notice, noticeClass] = NOTICE[state.state] || [];
  $('#connection-notice').hidden = !notice;
  $('#connection-notice').className = `notice ${noticeClass || ''}`;
  $('#connection-notice').textContent = notice || '';
  const paired = connection.hasCredentials || !!state.nodeId;
  $('#form-intro p').hidden = paired;
  token.placeholder = paired ? 'Leave empty to keep the current pairing' : 'Paste pairing token';
  $('#reset-btn').hidden = !(connection.host || connection.hasCredentials);
  $('#connection-panel').classList.toggle('compact', running && !state.pendingId);
  // Before pairing, existing grants stay manageable behind one quiet disclosure.
  const place = paired ? $('.content') : $('#sharing-unpaired');
  if ($('#sharing').parentElement !== place) place.append($('#sharing'));
  $('#sharing-unpaired').hidden = paired;
  $('#sharing').hidden = false;
}
async function refreshConnection() {
  [connection, state] = await Promise.all([send({ type: 'get_connection' }), send({ type: 'get_state' })]);
  render();
}
async function action(run) {
  const error = $('#action-error');
  error.hidden = true;
  try {
    await run();
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  }
}
$('#connection-form').onsubmit = (event) => {
  event.preventDefault();
  void action(async () => {
    await draftWrite;
    await send({
      type: 'connect',
      host: host.value.trim(),
      pairingToken: token.value.trim(),
      nodeName: name.value.trim(),
    });
    token.value = '';
    tokenTarget = null;
    await refreshConnection();
  });
};
$('#disconnect-btn').onclick = () =>
  action(async () => {
    await send({ type: 'disconnect' });
    await refreshConnection();
  });
$('#reset-btn').onclick = () =>
  action(async () => {
    await draftWrite;
    await send({ type: 'reset' });
    token.value = '';
    tokenTarget = null;
    // Forget clears any typed token; unsubmitted address and name edits remain.
    if (!host.disabled) saveDraft();
    await refreshConnection();
  });

// Sharing: the tab and window this popup was opened from come first; everything else is
// one disclosure away. The background resolves every tab in one request.
const LEVELS = { off: 'Off', ask: 'Ask', auto: 'Auto' };
const SOURCE = {
  tab: 'Set for this tab',
  window: 'From this window',
  default: 'Off by default',
  unsupported: 'Can’t be shared',
};
const sourceText = (sharing, windowLabel = 'this window') =>
  sharing.source === 'site'
    ? `Site rule · ${sharing.site}`
    : sharing.source === 'window'
      ? `From ${windowLabel}`
      : SOURCE[sharing.source];
const origin = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};
const pageHost = (url) => {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.host : url;
  } catch {
    return url;
  }
};
function control(kind, id, level, label, { reset, resetText, small, disabled, url } = {}) {
  const buttons = Object.entries(LEVELS)
    .map(
      ([value, text]) =>
        `<button type="button" class="seg seg-${value}" data-level="${value}" aria-pressed="${value === level}"${disabled ? ' disabled' : ''}>${text}</button>`,
    )
    .join('');
  const shown = url === undefined ? '' : ` data-origin="${escape(origin(url))}"`;
  return `<div class="control${small ? ' control-small' : ''}" data-kind="${kind}" data-id="${escape(id)}"${shown}><div class="segmented" role="group" aria-label="${escape(label)}">${buttons}</div>${reset ? `<button type="button" class="reset" data-level="inherit" title="${escape(reset)}" aria-label="${escape(reset)}">${escape(resetText || (small ? 'Reset' : reset))}</button>` : ''}</div>`;
}
const INHERITED = { site: 'site rule', window: 'window setting', default: 'default' };
// A tab's own rule names what clearing it restores; an inactive one names its site.
const inactiveText = (tab) =>
  `${LEVELS[tab.inactiveRule.level]} rule for ${pageHost(tab.inactiveRule.origin)}`;
const resetLabel = (tab) =>
  tab.source === 'tab'
    ? `Use ${INHERITED[tab.inherited.source]} · ${LEVELS[tab.inherited.level]}`
    : tab.inactiveRule
      ? `Clear ${inactiveText(tab)}`
      : null;
let currentWindowId = null,
  windowLabels = new Map(),
  pendingRequests = [];
// Re-rendering replaces the controls; keep keyboard focus on the same control, or on the
// selected level of the same scope when the focused button went away.
function focusedControl() {
  const button = document.activeElement,
    owner = button?.closest?.('[data-kind]'),
    area = owner?.parentElement.closest('[id]');
  if (!owner || !area || !$('#sharing').contains(owner)) return null;
  const scope = `#${area.id} [data-kind="${owner.dataset.kind}"][data-id="${CSS.escape(owner.dataset.id)}"]`;
  return [`${scope} [data-level="${button.dataset.level}"]`, `${scope} [aria-pressed="true"]`];
}
const html = (element, markup) => {
  if (element.renderedMarkup !== markup) element.innerHTML = element.renderedMarkup = markup;
};
async function sharing() {
  const data = await send({ type: 'get_sharing' });
  const focus = focusedControl();
  renderSharing(data);
  if (focus && !$('#sharing').contains(document.activeElement))
    (document.querySelector(focus[0]) || document.querySelector(focus[1]))?.focus();
}
function renderSharing(data) {
  const windows = data.windows;
  const current = windows.find((window) => window.id === currentWindowId);
  const tab = current?.tabs.find((entry) => entry.active);
  const tabSection = $('#current-tab');
  if (tab) {
    const supported = tab.source !== 'unsupported';
    tabSection.dataset.level = tab.level;
    $('#current-tab-source').textContent = sourceText(tab);
    html($('#current-tab-page'), `<div class="page-title">${escape(tab.title || pageHost(tab.url) || 'Untitled')}</div><div class="page-host">${escape(supported ? pageHost(tab.url) : 'Only web pages (http and https) can be shared.')}</div>`);
    html($('#current-tab-control'), control('tab', tab.id, supported ? tab.level : null, 'Sharing for this tab', {
      reset: resetLabel(tab),
      disabled: !supported,
      url: tab.url,
    }));
  } else {
    tabSection.dataset.level = 'off';
    $('#current-tab-source').textContent = '';
    html($('#current-tab-page'), '<div class="page-host">No tab available.</div>');
    html($('#current-tab-control'), '');
  }
  const windowSection = $('#current-window');
  if (current) {
    const following = current.tabs.filter((entry) => ['window', 'default'].includes(entry.source)).length;
    windowSection.dataset.level = current.level || 'off';
    $('#current-window-summary').textContent = `Applies to ${following} ${following === 1 ? 'tab' : 'tabs'}`;
    html($('#current-window-control'), control('window', current.id, current.level || 'off', 'Sharing for this window'));
  } else {
    $('#current-window-summary').textContent = '';
    html($('#current-window-control'), '<div class="page-host">No browser window.</div>');
  }

  let shown = 0;
  windowLabels = new Map(
    windows.map((window, index) => [window.id, window.id === currentWindowId ? 'This window' : `Window ${index + 1}`]),
  );
  renderConfirmations();
  html($('#tabs-list'), windows
    .map((window) => {
      const own = window.id === currentWindowId;
      const label = windowLabels.get(window.id);
      const rows = window.tabs
        .filter((entry) => entry.source !== 'unsupported')
        .map((entry) => {
          shown++;
          return `<div class="tab-item" data-tab-id="${entry.id}"><div class="tab-info"><div class="tab-title">${entry.active && own ? '<span class="here">This tab</span>' : ''}${escape(entry.title || 'Untitled')}</div><div class="tab-url">${escape([pageHost(entry.url), sourceText(entry, own ? 'this window' : 'window'), entry.inactiveRule && inactiveText(entry)].filter(Boolean).join(' · '))}</div></div>${control('tab', entry.id, entry.level, `Sharing for ${entry.title || 'tab'}`, { reset: resetLabel(entry), resetText: entry.inactiveRule ? 'Clear' : undefined, small: true, url: entry.url })}</div>`;
        })
        .join('');
      return `<div class="window-group${own ? ' own' : ''}"><div class="window-header"><h3>${label}</h3>${control('window', window.id, window.level || 'off', `Sharing for ${label}`, { small: true })}</div>${rows || '<div class="empty-state">No web pages</div>'}</div>`;
    })
    .join(''));
  $('#all-tabs-count').textContent = String(shown);
  const sites = Object.entries(data.sites);
  $('#site-rules-count').textContent = sites.length ? String(sites.length) : '';
  html(
    $('#domain-rules-list'),
    sites
      .map(
        ([site, level]) =>
          `<div class="rule-item"><span class="rule-domain">${escape(site)}</span>${control('domain', site, level, `Sharing for ${site}`, { reset: `Remove rule for ${site}`, resetText: 'Remove', small: true })}</div>`,
      )
      .join('') || '<div class="empty-state">No site rules</div>',
  );
}
$('#sharing').addEventListener('click', (event) => {
  const button = event.target.closest('[data-level]'),
    owner = button?.closest('[data-kind]');
  if (!owner || button.disabled) return;
  void action(async () => {
    const kind = owner.dataset.kind,
      id = owner.dataset.id,
      level = button.dataset.level;
    // No window rule already means Off, so Off removes the rule instead of storing a copy.
    const remove = level === 'inherit' || (kind === 'window' && level === 'off');
    // A positive tab grant is stored for the tab's current site; the background refuses it
    // when that is no longer the site this popup drew, and the view is refreshed.
    const positiveTab = kind === 'tab' && ['ask', 'auto'].includes(level);
    try {
      await send({
        type: `${remove ? 'remove' : 'set'}_${kind}_permission`,
        level,
        ...(kind === 'domain' ? { domain: id } : { [kind + 'Id']: Number(id) }),
        ...(positiveTab ? { expectedOrigin: owner.dataset.origin } : {}),
      });
    } catch (failure) {
      if (positiveTab) await sharing();
      throw failure;
    }
    await sharing();
  });
});
$('#add-domain-btn').onclick = () =>
  action(async () => {
    await send({
      type: 'set_domain_permission',
      domain: $('#new-domain-input').value,
      level: $('#new-domain-level').value,
    });
    $('#new-domain-input').value = '';
    await sharing();
  });

async function confirmations() {
  pendingRequests = (await send({ type: 'get_pending_confirmations' })).confirmations;
  renderConfirmations();
}
// Requests name their window with the same label as the window list.
function renderConfirmations() {
  const requests = pendingRequests;
  $('#confirmations-panel').hidden = !requests.length;
  $('#approvals-title').textContent = requests.length > 1 ? `Waiting for you (${requests.length})` : 'Waiting for you';
  html(
    $('#confirmations-list'),
    requests
      .map((entry) => {
        const where = windowLabels.get(entry.windowId) || 'Another window';
        const target = entry.toolName === 'browser_open' ? `New tab in ${where}` : where;
        return `<div class="confirmation-item" data-request-id="${escape(entry.requestId)}"><div class="approval-head"><span class="confirmation-tool">${escape(entry.toolName)}</span><span class="approval-who">${escape(entry.agentName)} · ${escape(entry.sessionId)}</span></div><div class="approval-page"><div class="page-title">${escape(entry.title || (entry.url ? pageHost(entry.url) : where))}</div>${entry.url ? `<div class="page-host" title="${escape(entry.url)}">${escape(entry.url)}</div>` : ''}<div class="approval-window">${escape(target)}</div></div><pre class="confirmation-args" tabindex="0" aria-label="Request details">${escape(JSON.stringify(entry.args, null, 2))}</pre><div class="confirmation-actions"><button type="button" class="btn btn-primary" data-approved="true">Allow</button><button type="button" class="btn btn-quiet" data-approved="false">Deny</button></div></div>`;
      })
      .join(''),
  );
}
$('#confirmations-list').onclick = (event) =>
  action(async () => {
    const button = event.target.closest('[data-approved]'),
      entry = button?.closest('[data-request-id]');
    if (!entry) return;
    await send({
      type: 'confirmation_response',
      requestId: entry.dataset.requestId,
      approved: button.dataset.approved === 'true',
    });
    await confirmations();
  });

// Coalesce bursts of tab events, but never postpone a refresh past one short interval:
// pages that keep changing their title must not hold back navigation or rule changes.
let pendingRefresh = null;
function refreshSharing() {
  pendingRefresh ??= setTimeout(() => {
    pendingRefresh = null;
    void sharing().catch(() => {});
  }, 50);
}
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'connection_state') {
    state = { state: message.state, nodeId: null, pendingId: null, ...message.detail };
    render();
    // Pairing completes or changes the stored connection; reload it with the new state.
    void refreshConnection().catch(() => {});
  }
  if (message.type === 'confirmations_changed') void confirmations();
  if (message.type === 'sharing_changed') refreshSharing();
});
chrome.tabs.onCreated.addListener(refreshSharing);
chrome.tabs.onRemoved.addListener(refreshSharing);
chrome.tabs.onActivated.addListener(refreshSharing);
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url || change.title || change.status) refreshSharing();
});

$('#browser-note').textContent = firefox
  ? 'In Firefox, the Agent’s clicks and typing are simulated page events, and the extension icon shows how many requests wait for you.'
  : 'Chrome shows a debugging banner while the Agent works in a tab; Cancel on it stops Browser Node.';
void action(async () => {
  const [conn, current, draft] = await Promise.all([
    send({ type: 'get_connection' }),
    chrome.windows.getCurrent(),
    getConnectionDraft(),
  ]);
  connection = conn;
  currentWindowId = current.id;
  state = await send({ type: 'get_state' });
  host.value = conn.host || '';
  name.value = conn.nodeName || '';
  // An active connection shows its stored settings; otherwise restore the exact draft.
  if (draft && !isRunning(state)) {
    host.value = draft.host;
    token.value = draft.pairingToken;
    name.value = draft.nodeName;
    tokenTarget = draft.pairingToken ? draft.tokenTarget || null : null;
  }
  render();
  await Promise.all([sharing(), confirmations()]);
}).finally(() => {
  document.body.dataset.ready = 'true';
});

if (firefox) {
  $('#page-javascript').hidden = false;
  const updateJavaScriptPermission = async () => {
    const allowed = await chrome.permissions.contains({ permissions: ['userScripts'] });
    $('#allow-javascript').hidden = allowed;
    $('#remove-javascript').hidden = !allowed;
  };
  $('#allow-javascript').onclick = () => {
    // Call directly in the user gesture; do not infer this grant from sharing.
    const request = chrome.permissions.request({ permissions: ['userScripts'] });
    void action(async () => {
      await request;
      await updateJavaScriptPermission();
    });
  };
  $('#remove-javascript').onclick = () =>
    action(async () => {
      await chrome.permissions.remove({ permissions: ['userScripts'] });
      await updateJavaScriptPermission();
    });
  chrome.permissions.onAdded.addListener(updateJavaScriptPermission);
  chrome.permissions.onRemoved.addListener(updateJavaScriptPermission);
  void updateJavaScriptPermission();
}
