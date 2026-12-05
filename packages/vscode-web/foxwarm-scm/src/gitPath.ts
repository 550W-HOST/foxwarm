export function normalizeGitRelativePath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.includes('..')) {
    throw new Error('relative path must not contain ..');
  }
  return segments.join('/');
}
