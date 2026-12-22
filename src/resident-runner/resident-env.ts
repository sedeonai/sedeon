/** The resident's MCP server gets exactly these names — the database address, KEK, signing key and model keys stay with the server.
 *  caFile (a path, NODE_EXTRA_CA_CERTS) only when the container was given one: behind the HTTPS proxy's own CA the MCP server must trust its root too. */
export function apiResidentEnv(o: { token: string; apiUrl: string; runner?: boolean; caFile?: string }): Record<string, string> {
  return { SEDEON_AGENT_TOKEN: o.token, SEDEON_API_URL: o.apiUrl, ...(o.runner ? { SEDEON_RESIDENT_RUNNER: '1' } : {}),
    ...(o.caFile ? { NODE_EXTRA_CA_CERTS: o.caFile } : {}) };
}

/** The runner's MCP server env from the runner's own: the API address may differ (SEDEON_RESIDENT_MCP_API_URL), and the CA file the
 *  supervisor gave the container is passed on — the runtime between them (claude) gets neither from its own environment. */
export function residentMcpEnv(env: Readonly<Record<string, string | undefined>>, o: { token: string; apiUrl: string }): Record<string, string> {
  return apiResidentEnv({ token: o.token, apiUrl: env['SEDEON_RESIDENT_MCP_API_URL'] ?? o.apiUrl, runner: true,
    ...(env['NODE_EXTRA_CA_CERTS'] ? { caFile: env['NODE_EXTRA_CA_CERTS'] } : {}) });
}
