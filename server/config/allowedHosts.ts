export function getAllowedViteHosts(): string[] {
  const hosts = new Set<string>(['localhost', '127.0.0.1']);
  const appUrl = process.env.APP_URL;
  if (appUrl && appUrl.trim()) {
    try {
      const parsed = new URL(appUrl.trim());
      if (parsed.hostname) {
        hosts.add(parsed.hostname);
      }
    } catch {
      // Ignore malformed APP_URL values
    }
  }
  const extra = process.env.VITE_ALLOWED_HOSTS;
  if (extra && extra.trim()) {
    for (const rawHost of extra.split(',')) {
      const trimmed = rawHost.trim();
      if (trimmed && trimmed !== '*' && trimmed.toLowerCase() !== 'true') {
        hosts.add(trimmed);
      }
    }
  }
  return Array.from(hosts);
}
