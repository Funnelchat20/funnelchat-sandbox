/**
 * Every route of the spec with a handler of its own, by `METHOD /path` exactly as in the spec, and how the sandbox
 * answers each route: with state, closed to every key, or shape only (the rest, see `openapi/shape.ts`).
 */
import { operations } from '../openapi/spec.js';
import { whatsappHandlers } from './whatsapp.js';
import { broadcastHandlers } from './broadcasts.js';
import { idempotent } from '../http/idempotency.js';
import type { HandlerTable } from '../http/context.js';
import { connectLinkHandlers } from './connect-links.js';
import { contactHandlers } from './contacts.js';
import { deviceHandlers } from './devices.js';
import { formHandlers } from './forms.js';
import { GATE_CLOSED, gateHandlers } from './gate.js';
import { GROUP_ACTION_ROUTES, groupHandlers } from './groups.js';
import { messageHandlers } from './messages.js';
import { readTypingHandlers } from './read-typing.js';
import { webhookHandlers } from './webhooks.js';

export const handlers: HandlerTable = {
  ...whatsappHandlers,
  ...broadcastHandlers,
  ...contactHandlers,
  ...messageHandlers,
  ...readTypingHandlers,
  ...deviceHandlers,
  ...connectLinkHandlers,
  ...formHandlers,
  ...groupHandlers,
  ...gateHandlers,
  ...webhookHandlers,
};

// Conversations scopes replay keys to the workspace and operation. Accounts uses its own resource slots.
for (const op of operations) {
  if (!op.operation.parameters?.some((p) => p.in === 'header' && p.name === 'Idempotency-Key')) continue;
  const route = op.method.toUpperCase() + ' ' + op.path;
  const handler = handlers[route];
  if (!handler || op.path === '/api/v1/devices' || op.path === '/api/v1/connect-links') continue;
  handlers[route] = (ctx) => idempotent(ctx, ctx.workspace.id + '|' + route, () => handler(ctx));
}

/**
 * - `stateful`: a handler of its own, with state and events;
 * - `closed`: no key enables it, `403 route_not_available` (the gate's routes, and the group actions with
 *   `--no-group-actions`);
 * - `shape-only`: no handler, the answer of the spec with nothing stored or emitted.
 */
export type Simulation = 'stateful' | 'closed' | 'shape-only';

export function simulationOf(route: string, groupActions: boolean): Simulation {
  if (GATE_CLOSED.has(route) || (!groupActions && GROUP_ACTION_ROUTES.has(route))) return 'closed';
  return Object.hasOwn(handlers, route) ? 'stateful' : 'shape-only';
}
