import { body, listContext, noContent, ok, type HandlerContext, type HandlerTable } from '../http/context.js';
import { ApiError, fieldError, objectNotFound } from '../http/errors.js';
import { paginate } from '../http/paginate.js';
import { sees } from '../state/workspaces.js';
import { randomAlnum } from '../util.js';
import { phone } from './whatsapp.js';

type Fields = Record<string, unknown>;
export interface Broadcast {
  id: string;
  workspace: number;
  device_id: string | null;
  name: string;
  status: number;
  contacts_count: number;
  paused?: number;
  details: Fields;
}

function resource({ workspace: _, paused: __, details, ...row }: Broadcast) {
  return { ...details, ...row, send_at: details.send_at ?? '' };
}

function create(ctx: HandlerContext) {
  const b = body(ctx);
  const { device, state } = b.is_draft && !b.device_id ? {} : phone(ctx, b.device_id, false);
  const message = (b.message ?? {}) as Fields;
  if (!b.is_draft && !b.message) throw fieldError('message', 'Falta el mensaje.');
  if (b.message) {
    const allowed = message.type === 0 ? ['text'] : message.type === 1 ? ['file', 'caption'] : ['template_id', 'variables', 'header_file'];
    for (const key of Object.keys(message))
      if (key !== 'type' && !allowed.includes(key)) throw fieldError('message.' + key, 'El campo no corresponde al tipo de mensaje.');
    if (!message[allowed[0]!]) throw fieldError('message.' + allowed[0], 'Campo obligatorio.');
  }
  const audience = (b.audience ?? {}) as Fields;
  const store = ctx.app.store;

  if ((message.type === 2 && device?.provider === 1) || (b.shipping_speed != null && device?.provider === 2))
    throw new ApiError(422, 'provider_unsupported', 'Revisa el tipo de número.');
  const template = message.type === 2 ? store.templates.get(String(message.template_id)) : undefined;
  if (message.type === 2 && (!template || !sees(ctx.workspace, template.workspaceId) || (device && template.deviceId !== device.id)))
    throw objectNotFound();

  if (!b.is_draft && b.send_mode === 'schedule' && !b.send_at) throw fieldError('send_at', 'Indica la fecha de envío.');
  const tags = (audience.tags ?? []) as string[],
    some = (audience.some_tags ?? []) as string[],
    excluded = (audience.exclude_tags ?? []) as string[];
  const count = [...store.contacts.values()].filter(
    (c) =>
      sees(ctx.workspace, c.workspaceId) &&
      !state?.blocked.has(c.id) &&
      (!audience.only_with_phone || c.phone) &&
      tags.every((t) => c.tags.has(t)) &&
      (!some.length || some.some((t) => c.tags.has(t))) &&
      !excluded.some((t) => c.tags.has(t)) &&
      (!audience.exclude_never_replied || store.lastInbound.has(c.id + ':' + device?.id)),
  ).length;
  if (b.dry_run)
    return ok({
      contacts_count: count,
      cost: {
        estimate: 0,
        currency: 'USD',
        is_partial: !!template && count > 0,
        category: template && ['MARKETING', 'UTILITY'].includes(template.category) ? template.category.toLowerCase() : null,
      },
    });
  if (count > 20000) throw new ApiError(422, 'audience_too_large', 'Demasiados contactos.');
  if (!b.is_draft && device?.provider === 1 && count > 20 && !b.accept_risk)
    throw new ApiError(422, 'risk_not_accepted', 'Confirma el riesgo.', { risk: { contacts_count: count } });
  const now = new Date().toISOString();
  const row: Broadcast = {
    id: 'bcs_' + randomAlnum(23),
    workspace: ctx.workspace.id,
    name: String(b.name),
    device_id: device?.id ?? null,
    contacts_count: count,
    status: b.is_draft ? 8 : b.send_mode === 'schedule' ? 0 : b.send_mode === 'after_approval' ? 7 : 1,
    details: {
      template_id: template?.id ?? null,
      template: null,
      folder: null,
      value: b.message ? { type: message.type, value: message.text ?? message.file ?? message.template_id } : null,
      template_variables: message.variables ?? null,
      template_button_flows: null,
      reply_flow_id: null,
      direct_send: null,
      variations: [],
      variations_approval: null,
      included_tags: [],
      excluded_tags: [],
      some_tags: [],
      countries: audience.countries ?? [],
      kanban_setting_id: null,
      kanban_stage_ids: [],
      only_stagnant: false,
      lead_score_categories: [],
      lead_score_min: null,
      lead_score_max: null,
      custom_field_filters: [],
      custom_field_filter_fields: [],
      exclude_never_replied: !!audience.exclude_never_replied,
      exclude_us_numbers: false,
      date_from: '',
      date_to: '',
      send_at: b.is_draft ? null : (b.send_at ?? null),
      delivered_messages_count: 0,
      readed_messages_count: 0,
      created_at: now,
      updated_at: now,
      shipping_speed: b.shipping_speed ?? 1,
      risk_acceptance: null,
      missing_data_audit: null,
      smart_send: false,
      smart_send_state: null,
      number_brake_until: null,
      failure_reason: null,
      awaiting_manual_start: false,
      send_mode: b.send_mode ?? 'now',
      protect_template_category: false,
      adviser_id: null,
      adviser_name: null,
      publish_as_status: false,
      audience_selection: null,
    },
  };
  store.broadcasts.set(row.id, row);
  return ok(
    {
      id: row.id,
      name: row.name,
      status: row.status,
      contacts_count: count,
      send_at: row.details.send_at,
      send_mode: row.details.send_mode,
      awaiting_manual_start: false,
    },
    201,
  );
}

function change(ctx: HandlerContext) {
  const rows = ctx.app.store.broadcasts;
  const row = rows.get(String(ctx.path.broadcast));
  if (!row || row.workspace !== ctx.workspace.id) throw objectNotFound();
  if (ctx.op.method === 'get') return ok(resource(row));
  if (ctx.op.method === 'delete') {
    rows.delete(row.id);
    return noContent();
  }
  const action = ctx.op.path.split('/').pop();
  const now = Date.now();
  if (action === 'pause') {
    if (row.status !== 1)
      throw new ApiError(409, row.status === 9 ? 'broadcast_already_paused' : 'broadcast_not_running', 'La difusión no está en curso.');
    row.status = 9;
    row.paused = now;
    ctx.app.webhooks.emit(
      'broadcast.paused',
      { broadcast: { id: row.id, name: row.name }, reason: 'manual', quality: null, quality_baseline: null, template: null },
      { workspaceId: row.workspace },
    );
  } else if (action === 'resume') {
    if (row.status !== 9) throw new ApiError(403, 'forbidden', 'La difusión no está pausada.');
    row.status = 1;
  } else if (action === 'cancel') {
    row.status = 3;
    row.details.failure_reason = 'cancelled';
  } else if (action === 'start') {
    if (!row.device_id || !row.details.value) throw fieldError('message', 'Completa el borrador antes de enviarlo.');
    if (row.status !== 8 && !row.details.awaiting_manual_start) throw new ApiError(409, 'broadcast_not_pending', 'La difusión no está pendiente.');
    row.status = 1;
  } else {
    const b = body(ctx);
    if (![0, 7, 8].includes(row.status) || (row.status === 0 && Date.parse(String(row.details.send_at)) <= now))
      throw new ApiError(409, 'broadcast_not_editable', 'La difusión no se puede editar.');
    const deviceId = b.device_id ?? row.device_id;
    const device = deviceId ? phone(ctx, deviceId, false).device : null;
    const previous = row.details.value as Fields | null;
    const value = 'value' in b ? { type: b.type ?? previous?.type ?? 0, value: b.value } : previous;
    const mode = b.send_mode ?? row.details.send_mode;
    const draft = b.as_draft ?? row.status === 8;
    if ((device?.provider === 2 && b.shipping_speed != null) || (device?.provider === 1 && value?.type === 2))
      throw new ApiError(422, 'provider_unsupported', 'Revisa el tipo de número.');
    if (!draft && (!device || !value?.value)) throw fieldError('value', 'Completa el mensaje y el número.');
    if (!draft && mode === 'schedule' && !(b.send_at ?? row.details.send_at)) throw fieldError('send_at', 'Indica la fecha de envío.');
    if (value?.type === 2) {
      const template = ctx.app.store.templates.get(String(value.value));
      if (!template || !sees(ctx.workspace, template.workspaceId) || (device && template.deviceId !== device.id)) throw objectNotFound();
    }
    row.device_id = device?.id ?? null;
    if (b.name) row.name = String(b.name);
    row.details.value = value;
    row.details.template_id = value?.type === 2 ? value.value : null;
    for (const field of [
      'send_mode',
      'send_at',
      'shipping_speed',
      'template_variables',
      'template_button_flows',
      'countries',
      'exclude_never_replied',
      'publish_as_status',
    ])
      if (field in b) row.details[field] = b[field];
    row.status = draft ? 8 : mode === 'schedule' ? 0 : mode === 'after_approval' ? 7 : 1;
  }
  row.details.updated_at = new Date(now).toISOString();
  if (action === 'resume')
    return ok({
      message: 'Broadcast resumed.',
      paused_seconds: Math.floor((now - row.paused!) / 1000),
      resumed_from_contact: 1,
      total_contacts: row.contacts_count,
    });
  if (action === 'pause' || action === 'cancel') return ok({ message: action === 'pause' ? 'Broadcast paused.' : 'Broadcast cancelled.' });
  return ok(resource(row));
}

export const broadcastHandlers: HandlerTable = {
  'POST /api/v1/broadcasts': create,
  'GET /api/v1/broadcasts': (ctx) => {
    const q = ctx.query;
    const rows = [...ctx.app.store.broadcasts.values()].filter((r) => {
      if (r.workspace !== ctx.workspace.id || (q.device_id && r.device_id !== q.device_id)) return false;
      if (q.name && !r.name.toLowerCase().includes(String(q.name).toLowerCase())) return false;
      if (Array.isArray(q.status) && !q.status.map(Number).includes(r.status)) return false;
      if (q.send_type && (r.details.send_mode === 'schedule' ? 'scheduled' : 'immediate') !== q.send_type) return false;
      if (q.device_type && (ctx.app.store.devices.get(r.device_id ?? '')?.provider === 2 ? 'api' : 'business') !== q.device_type) return false;
      if (q.send_at_from && String(r.details.send_at ?? '') < String(q.send_at_from)) return false;
      if (q.send_at_to && String(r.details.send_at ?? '') > String(q.send_at_to)) return false;
      for (const key of ['publish_as_status', 'awaiting_manual_start']) if (q[key] && (q[key] === 'only') !== r.details[key]) return false;
      return true;
    });
    const field = String(q.orderBy ?? 'created_at');
    const key = (r: Broadcast) => String(field === 'name' ? r.name : r.details[field]);
    rows.sort((a, b) => key(a).localeCompare(key(b)) * (q.orderByMethod === 'asc' ? 1 : -1));
    return ok(paginate(rows, listContext(ctx), resource));
  },
  'GET /api/v1/broadcasts/{broadcast}': change,
  'PUT /api/v1/broadcasts/{broadcast}': change,
  'DELETE /api/v1/broadcasts/{broadcast}': change,
};
for (const action of ['pause', 'resume', 'cancel', 'start']) broadcastHandlers['POST /api/v1/broadcasts/{broadcast}/' + action] = change;
