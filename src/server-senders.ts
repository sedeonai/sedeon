/**
 * The server acts, and sends notices, under ids of its own: 'system', and ids that start with 'system:' (the urgent-report, risk, disclosure,
 * meeting sweep and task notices among them). None of them is a principal — no registration row, no membership — so the checks a principal's
 * sends pass (suspension) do not apply to them. No organization may register one of these ids or add one to its members: a row for one would let
 * that organization suspend it, and a suspended server sender would silence the server's notices in every organization.
 */
export function isServerSenderId(id: string): boolean {
  return id === 'system' || id.startsWith('system:');
}

export class ReservedAgentIdError extends Error {
  constructor(agent_id: string) {
    super(`agent_id ${agent_id} is reserved for the server's own senders ('system' and ids that start with 'system:') — choose another id`);
    this.name = 'ReservedAgentIdError';
  }
}
