// The caller writes directMcpGuard's message to stderr only — mcp's stdout is the protocol channel.

/** The signature is not verified — this is not a security boundary but a check that stops a misconfigured resident before the DB is opened (signature verification is done afterwards by auth). */
export function unverifiedSub(token: string | null): string | null {
  if (!token) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { sub?: unknown };
    return typeof json.sub === 'string' ? json.sub : null;
  } catch { return null; }
}

export interface DirectMcpGuard { refuse: boolean; warn: boolean; message: string }

export function directMcpGuard(token: string | null, allowDirect: boolean): DirectMcpGuard {
  const sub = unverifiedSub(token);
  if (sub?.startsWith('agent:') && !allowDirect) {
    return { refuse: true, warn: false, message: `The mcp command without SEDEON_API_URL opens the database directly — a resident (${sub}) must not hold database credentials. `
      + 'Point SEDEON_API_URL at the server (api mode). Operators can diagnose with --allow-direct-db.' };
  }
  return { refuse: false, warn: true, message: allowDirect
    ? 'direct database mode (--allow-direct-db) — this process holds database credentials and skips the server\'s permission checks'
    : 'direct database mode — for operators only; residents must run with SEDEON_API_URL (api mode)' };
}
