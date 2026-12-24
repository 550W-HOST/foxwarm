// Each built-in extension is bundled independently. Its workbench supplies the
// launching Session once; the server checks every request against current access.
export type WorkSession = { sessionId: string; nodeId: string };
let work: WorkSession | null = null;

export async function bindWorkSession(commands: typeof import('vscode').commands) {
  work = await commands.executeCommand<WorkSession | null>('foxwarm.workSession') ?? null;
  return work;
}

export function sessionUrl(url: string): string {
  if (!work) return url;
  const target = new URL(url);
  target.searchParams.set('sessionId', work.sessionId);
  if (!target.searchParams.has('nodeId')) target.searchParams.set('nodeId', work.nodeId);
  return target.toString();
}

export function isWorkSession(): boolean {
  return work !== null;
}
