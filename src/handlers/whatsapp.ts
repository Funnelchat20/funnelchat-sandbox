import { body, listContext, noContent, ok, type HandlerContext, type HandlerTable } from '../http/context.js';
import { ApiError, fieldError, objectNotFound } from '../http/errors.js';
import { paginate } from '../http/paginate.js';
import { contentHash } from '../messaging/rules.js';
import { contactResource, publicMessage } from '../state/resources.js';
import { sees } from '../state/workspaces.js';
import { asId, randomAlnum } from '../util.js';
import { eventContact, getContact, outsideWorkspace } from './contacts.js';
import { clientReference, getDevice, send } from './messages.js';

type Fields = Record<string, unknown>;
export class PhoneState {
  blocked = new Map<string, string>();
  reports = new Set<string>();
  deletedChats = new Set<string>();
  lists = new Map<string, Fields>();
  products = new Map<string, Fields>();
  collections = new Map<string, { id: string; name: string; product_ids: string[]; status: string }>();
  statuses = new Map<string, Fields>();
  replies = new Map<string, Fields>();
  cart = true;
  next = 1000000000000000;
}

function reject(code = 'provider_unsupported'): never {
  throw new ApiError(422, code, 'La operación no está disponible para este número o mensaje.');
}

export function phone(ctx: HandlerContext, id: unknown, qrOnly = true) {
  const device = getDevice(ctx.app, id);
  if (!sees(ctx.workspace, device.workspaceId)) throw outsideWorkspace();
  if (qrOnly && device.provider !== 1) reject();
  if (!device.connected) reject(ctx.op.path.includes('/transmission-lists') ? 'device_unavailable' : 'device_disconnected');
  const phones = ctx.app.store.phones;
  const state = phones.get(device.id) ?? new PhoneState();
  phones.set(device.id, state);
  return { device, state };
}

function richSend(ctx: HandlerContext) {
  const b = body(ctx);
  const kind = ctx.op.path.split('/').pop()!;
  const contact = getContact(ctx.app, ctx.path.contact, ctx.workspace);
  const { device, state } = phone(ctx, b.device_id, false);
  const qr = device.provider === 1;
  if (!qr && kind === 'otp')
    throw new ApiError(422, 'template_required', 'Usa una plantilla de autenticación.', { next_step: 'Envía una plantilla de autenticación.' });
  if (!qr && !['location', 'carousel', 'cta-buttons'].includes(kind)) reject();
  if (kind === 'pix' && !device.number?.startsWith('55')) reject('pix_not_available');
  if (kind === 'product' && !state.products.has(String(b.product_id)))
    throw fieldError('product_id', 'El producto no existe en el catálogo del número.');
  if (kind === 'order') {
    const payment = b.payment as Fields | undefined;
    if (payment && !device.number?.startsWith('55')) reject('payment_not_available');
    if (payment && !payment.pix && payment.card !== true) throw fieldError('payment', 'Indica PIX o tarjeta.');
    if ((b.items as Fields[]).some((item) => String(item.name).includes('{paylink_')))
      throw fieldError('items', 'El nombre no admite links de pago.');
  }
  if (kind === 'video-note' && !/\.mp4(?:[?#]|$)/i.test(String(b.file)))
    throw new ApiError(415, 'unsupported_media_type', 'La nota de video debe ser MP4.');
  if (kind === 'carousel') {
    const cards = b.cards as Fields[];
    if (!Array.isArray(cards) || cards.length < 2 || cards.length > 10 || JSON.stringify(b).includes('{paylink_'))
      throw fieldError('cards', 'Revisa las tarjetas.');
    const formats = cards.map((card, i) => {
      const buttons = card.buttons as Fields[];
      if (!Array.isArray(buttons) || !buttons.length || buttons.length > 2 || (buttons.length > 1 && buttons.some((x) => x.type !== 'reply')))
        throw fieldError('cards.' + i + '.buttons', 'Revisa los botones.');
      for (const button of buttons)
        if (button.type === 'url' && !String(button.url).startsWith('https://'))
          throw fieldError('cards.' + i + '.buttons', 'Se requiere una URL HTTPS.');
      return [card.file_type, ...buttons.map((x) => x.type)].join(':');
    });
    if (new Set(formats).size !== 1) reject('carousel_cards_inconsistent');
    if (qr && cards[0]!.file_type === 'video') reject();
  }
  if (kind === 'cta-buttons') {
    const buttons = b.buttons as Fields[];
    if (buttons.length > (qr ? 3 : 1)) reject('too_many_buttons');
    if (!qr && buttons.some((x) => x.type === 'call')) reject('buttons_not_supported_for_provider');
  }
  const type = kind === 'location' ? kind : kind === 'video-note' ? 'video_note' : kind === 'cta-buttons' ? 'text' : 'interactive';
  const { client_reference: reference, ...payload } = b;
  const [message] = send(ctx, {
    device,
    contact,
    profile: 'free_form',
    mac: true,
    clientReference: clientReference({ client_reference: reference }),
    items: [
      {
        type,
        text: typeof b.text === 'string' ? b.text : null,
        file: typeof b.file === 'string' ? b.file : null,
        hash: contentHash(kind, JSON.stringify(payload)),
      },
    ],
  });
  const { text, payment, ...fields } = payload;
  delete fields.device_id;
  const detail = kind === 'carousel' ? fields.cards : kind === 'product' || kind === 'catalog' ? { ...fields, catalog_phone: device.number } : fields;
  message!.content = JSON.stringify(kind === 'location' ? fields : { message: text ?? null, [kind]: detail, ...(payment ? { payment } : {}) });
  return ok({ message: publicMessage(message!), warnings: [] });
}

function changeMessage(ctx: HandlerContext) {
  const contact = getContact(ctx.app, ctx.path.contact, ctx.workspace);
  const m = ctx.app.store.messages.get(asId(ctx.path.message));
  if (!m || m.contactId !== contact.id || !m.deviceId) throw objectNotFound();
  const b = body(ctx);
  if (b.device_id && b.device_id !== m.deviceId) throw objectNotFound();
  phone(ctx, m.deviceId);
  const emit = (type: string, data: Fields) => ctx.app.webhooks.emit(type, { ...data, device_id: m.deviceId }, { workspaceId: contact.workspaceId });
  const age = Date.now() - m.createdAt.getTime();
  const put = ctx.op.method === 'put';
  if (ctx.op.path.endsWith('/pin')) {
    m.pinUntil = put ? Date.now() + Number(b.duration_days ?? 7) * 86400000 : 0;
    emit(put ? 'message.pinned' : 'message.unpinned', {
      message_id: m.id,
      contact_id: contact.id,
      pinned: put,
      occurred_at: new Date().toISOString(),
      ...(put ? { duration_days: b.duration_days, pinned_until: new Date(m.pinUntil).toISOString() } : {}),
    });
    return ok({ message_id: m.id, pinned: put, status: 'queued' }, 202);
  }
  if (put) {
    if (!m.own || m.type !== 'text' || age > 900000 || m.deletedAt) reject('message_not_editable');
    const ref = clientReference(b);
    m.text = String(b.text);
    m.editedAt = m.updatedAt = new Date();
    emit('message.edited', { message: { id: m.id, type: m.type, text: m.text, edited_at: m.editedAt.toISOString() }, contact: { id: contact.id } });
    return ok({ message: { id: m.id, type: m.type, status: 'edit_pending', edited_at: m.editedAt.toISOString(), client_reference: ref } }, 202);
  }
  const scope = ctx.query.scope;
  if (!m.own || !['sent', 'delivered', 'read'].includes(m.status ?? '') || (scope === 'everyone' && age > 172800000)) reject('message_not_deletable');
  if (scope === 'me') ctx.app.store.messages.delete(m.id);
  emit('message.deleted', { message: { id: m.id }, contact: { id: contact.id }, scope });
  m.deletedScope = String(scope);
  if (scope === 'everyone') {
    m.deletedAt = m.updatedAt = new Date();
    m.text = m.file = null;
    m.content = '';
    m.pinUntil = 0;
  }
  return ok({ message_id: m.id, scope, status: 'queued' }, 202);
}

function changeContact(ctx: HandlerContext) {
  const b = body(ctx);
  const action = ctx.op.path.split('/').pop();
  const c = getContact(ctx.app, ctx.path.contact, ctx.workspace);
  const { device, state } = phone(ctx, b.device_id ?? ctx.query.device_id, action !== 'block');
  if (action === 'chat') {
    state.deletedChats.add(c.id);
    const time = new Date().toISOString();
    ctx.app.webhooks.emit(
      'chat.deleted',
      { contact_id: c.id, device_id: device.id, requested_at: time, occurred_at: time },
      { workspaceId: c.workspaceId },
    );
    return ok({ contact_id: c.id, device_id: device.id, status: 'queued' }, 202);
  }
  if (action === 'refresh-image') {
    c.image = 'sandbox-' + randomAlnum(16) + '.jpg';
    return ok({ contact: contactResource(ctx.app.store, c, 'show'), updated: true });
  }
  const report = action === 'report';
  if (report) state.reports.add(c.id);
  const blocked = report ? b.block === true || state.blocked.has(c.id) : b.blocked === true;
  if (blocked !== state.blocked.has(c.id)) {
    if (blocked && device.provider === 2 && !ctx.app.store.windowOpen(c.id, device.id, new Date())) reject('block_requires_recent_conversation');
    if (blocked) state.blocked.set(c.id, new Date().toISOString());
    else state.blocked.delete(c.id);
    ctx.app.webhooks.emit(
      blocked ? 'contact.blocked' : 'contact.unblocked',
      { contact: eventContact(c), device_id: device.id, [blocked ? 'blocked_at' : 'unblocked_at']: new Date().toISOString(), source: 'api' },
      { workspaceId: c.workspaceId },
    );
  }
  return ok({ contact: { id: c.id, ...(report ? { reported: true } : {}), blocked, blocked_at: state.blocked.get(c.id) ?? null } });
}

function lists(ctx: HandlerContext) {
  const { state } = phone(ctx, ctx.path.device);
  const b = body(ctx);
  if (ctx.op.method === 'get') {
    const page = Number(ctx.query.page ?? 1),
      perPage = Number(ctx.query.perPage ?? 25);
    return ok({ data: [...state.lists.values()].slice((page - 1) * perPage, page * perPage), meta: { current_page: page, per_page: perPage } });
  }
  const id = String(ctx.path.list ?? state.next++ + '@broadcast');
  const old = state.lists.get(id);
  if (ctx.path.list && !old) throw objectNotFound();
  if (ctx.op.method === 'delete') {
    state.lists.delete(id);
    return noContent();
  }
  const phones = b.phones as string[];
  const list = { id, name: b.name ?? old?.name, phones, members_count: phones.length };
  state.lists.set(id, list);
  return ok({ list }, old ? 200 : 201);
}

function catalog(ctx: HandlerContext) {
  const { state } = phone(ctx, ctx.path.device);
  const b = body(ctx);
  const { method, path } = ctx.op;
  if (path.endsWith('/config')) return ok({ cart_enabled: (state.cart = b.cart_enabled === true) });
  const productId = String(ctx.path.product);
  const product = state.products.get(productId);
  if (ctx.path.product && !product) throw objectNotFound();
  const collection = state.collections.get(String(ctx.path.collection));
  if (ctx.path.collection && !collection) throw objectNotFound();
  if (method === 'get') {
    if (product) return ok({ product });
    if (path.endsWith('/collections')) return ok({ data: [...state.collections.values()], next_cursor: null });
    const own = !ctx.path.phone || String(ctx.path.phone) === getDevice(ctx.app, ctx.path.device).number;
    const data = collection ? collection.product_ids.map((id) => state.products.get(id)) : own ? [...state.products.values()] : [];
    return ok({ data, cart_enabled: state.cart, next_cursor: null });
  }
  if (collection) {
    if (method === 'delete' && !product) {
      state.collections.delete(collection.id);
      return noContent();
    }
    if (product) collection.product_ids = collection.product_ids.filter((id) => id !== productId);
    else if (method === 'put') collection.name = String(b.name);
    else collection.product_ids = [...new Set([...collection.product_ids, ...productIds()])];
    return ok({ collection });
  }
  if (product) {
    state.products.delete(productId);
    for (const row of state.collections.values()) row.product_ids = row.product_ids.filter((id) => id !== productId);
    return noContent();
  }
  function productIds() {
    const ids = (b.product_ids ?? []) as string[];
    if (ids.some((id) => !state.products.has(id))) throw objectNotFound();
    return ids;
  }
  const id = String(state.next++);
  if (path.endsWith('/collections')) {
    const row = { id, name: String(b.name), product_ids: productIds(), status: 'APPROVED' };
    state.collections.set(id, row);
    return ok({ collection: row }, 201);
  }
  const row = { retailer_id: null, description: null, sale_price: null, url: null, is_hidden: false, ...b, id, availability: 'in stock' };
  state.products.set(id, row);
  return ok({ product: row }, 201);
}

const contact = '/api/v1/contacts/{contact}';
const device = '/api/v1/devices/{device}';
export const whatsappHandlers: HandlerTable = {
  ['GET ' + device + '/blocked-contacts']: (ctx) => {
    const { state } = phone(ctx, ctx.path.device, false);
    return ok(
      paginate(
        [...ctx.app.store.contacts.values()].filter((c) => sees(ctx.workspace, c.workspaceId) && state.blocked.has(c.id)),
        listContext(ctx),
        (c) => ({ contact_id: c.id, name: c.name, phone: c.phone, blocked_at: state.blocked.get(c.id), blocked_by: null }),
      ),
    );
  },
  ['POST ' + device + '/whatsapp-status']: (ctx) => {
    const { state } = phone(ctx, ctx.path.device);
    const b = body(ctx);
    if (b.type === 'text' ? !b.text : !b.file) throw fieldError(b.type === 'text' ? 'text' : 'file', 'Campo obligatorio.');
    const status = { id: randomAlnum(24), type: b.type, expires_at: new Date(Date.now() + 86400000).toISOString() };
    state.statuses.set(status.id, { ...b, ...status });
    return ok({ status });
  },
  ['POST ' + device + '/whatsapp-status/{status}/reply']: (ctx) => {
    const { state } = phone(ctx, ctx.path.device);
    const b = body(ctx);
    if (b.type === 'text' ? !b.text : !b.file) throw fieldError(b.type === 'text' ? 'text' : 'file', 'Campo obligatorio.');
    const reply = { id: randomAlnum(24), status_id: ctx.path.status, phone: b.phone, type: b.type };
    state.replies.set(reply.id, { ...b, ...reply });
    return ok({ reply });
  },
};
for (const type of ['location', 'carousel', 'video-note', 'cta-buttons', 'otp', 'pix', 'catalog', 'order', 'product'])
  whatsappHandlers['POST ' + contact + '/message/' + type] = richSend;
for (const method of ['PUT', 'DELETE'])
  for (const suffix of ['', '/pin']) whatsappHandlers[method + ' ' + contact + '/messages/{message}' + suffix] = changeMessage;
for (const route of ['PUT block', 'POST report', 'DELETE chat', 'POST refresh-image']) {
  const [method, action] = route.split(' ');
  whatsappHandlers[method + ' ' + contact + '/' + action] = changeContact;
}
for (const method of ['GET', 'POST', 'PUT', 'DELETE'])
  whatsappHandlers[method + ' ' + device + '/transmission-lists' + (['PUT', 'DELETE'].includes(method) ? '/{list}' : '')] = lists;
for (const route of [
  'GET products',
  'POST products',
  'GET products/{product}',
  'DELETE products/{product}',
  'GET numbers/{phone}/products',
  'GET collections',
  'POST collections',
  'PUT collections/{collection}',
  'DELETE collections/{collection}',
  'GET collections/{collection}/products',
  'POST collections/{collection}/products',
  'DELETE collections/{collection}/products/{product}',
  'PUT config',
]) {
  const [method, suffix] = route.split(' ');
  whatsappHandlers[method + ' ' + device + '/catalog/' + suffix] = catalog;
}
