// Sample connector plugin for tests — it only has to satisfy the Connector shape { kind, evaluate, version? } (checked at runtime).
export const connector = {
  kind: 'hello',
  version: () => 'v1',
  evaluate: async () => 42,
};
