// Sessions whose first message New agent wrote into the composer. The empty Chat then says so and
// asks to send it, also after a reload of this tab; once the Session has a message nothing shows.
const KEY = 'foxwarm_prepared_message_v1'

const read = (): string[] => {
  try { const value = JSON.parse(sessionStorage.getItem(KEY) || '[]'); return Array.isArray(value) ? value : [] } catch { return [] }
}

export function markPreparedMessage(sessionId: string): void {
  try { sessionStorage.setItem(KEY, JSON.stringify([...read().filter(id => id !== sessionId), sessionId].slice(-20))) } catch { /* The usual hint shows. */ }
}

export const hasPreparedMessage = (sessionId: string): boolean => read().includes(sessionId)
