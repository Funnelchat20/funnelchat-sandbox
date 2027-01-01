/**
 * Sending, the history and the message lookup (conversations domain), and the templates. The numbers are in devices.ts.
 *
 * As conversations v1.18.10 answers them in production: with an API key, every send that registers messages answers
 * `200` right away with the queued message (`{message: {...}}`, `{messages: [...]}` for cards, `message` in each
 * forward item; `ApiKeySendResponse`, `PublicMessageResource`), after the rules of each route, in their order.
 *
 * Workspaces (conversations v1.19.7): a contact or a number of another workspace answers `404 {"message": ""}` (a
 * note only checks the account), a template of another workspace is not listed, and a template created by a key
 * lands in its workspace.
 */
import type { SandboxApp } from '../app.js';
import { body, listContext, noContent, ok, type HandlerContext, type HandlerResult, type HandlerTable } from '../http/context.js';
import { ApiError, fieldError, notFound, objectNotFound, RawApiError, validationFailed } from '../http/errors.js';
import { cursorPaginate, paginate } from '../http/paginate.js';
import { extensionOf, resolveFile, type UnsupportedStyle } from '../messaging/files.js';
import { createMessage, scheduleLifecycle } from '../messaging/lifecycle.js';
import { canonicalParams, templateFileErrors, templateParamsErrors } from '../messaging/template-params.js';
import {
  checkSend,
  contentHash,
  failureFor,
  macRejection,
  recordSend,
  rejection,
  takeForcedFailure,
  type SendCheck,
  type SendProfile,
} from '../messaging/rules.js';
import { historyMessage, publicMessage, templateResource } from '../state/resources.js';
import type { Contact, Device, Message, Template } from '../state/store.js';
import { sees } from '../state/workspaces.js';
import { getContact, isBsuid, outsideWorkspace, sendRecipient } from './contacts.js';
import { asId } from '../util.js';

export function getDevice(app: SandboxApp, id: unknown, field = 'device_id'): Device {
  const device = app.store.devices.get(asId(id));
  // A number of another account is a validation error on `device_id`, not a 404 (conversations).
  if (!device) throw fieldError(field, `El valor seleccionado en ${field} no es válido.`);
  return device;
}

/** `ClientReference::rules()`: optional, 1 to 64 visible ASCII characters, no spaces. */
const CLIENT_REFERENCE = /^[\x21-\x7E]{1,64}$/;

export function clientReference(b: Record<string, unknown>): string | null {
  const value = b.client_reference;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw fieldError('client_reference', 'El campo client_reference debe ser una cadena de caracteres.');
  if (value.length > 64) throw fieldError('client_reference', 'El campo client_reference no debe tener más de 64 caracteres.');
  if (!CLIENT_REFERENCE.test(value)) throw fieldError('client_reference', 'El formato del campo client_reference no es válido.');
  return value;
}

interface Outgoing {
  type: string;
  text: string | null;
  file: string | null;
  templateId?: string | null;
  options?: { id: string; label: string }[] | null;
  hash: string;
}

/**
 * conversations `InteractiveMenu::normalize()`: the choices as WhatsApp shows them, the label trimmed and cut to 20
 * characters for buttons (1 to 3) or 24 for a list (4 to 10). What the contact taps comes back with that label.
 */
function menuOptions(options: unknown[]): { id: string; label: string }[] {
  const max = options.length <= 3 ? 20 : 24;
  return options.map((option) => {
    const o = (typeof option === 'object' && option !== null ? option : {}) as Record<string, unknown>;
    return { id: String(o.id ?? ''), label: [...String(o.label ?? '').trim()].slice(0, max).join('') };
  });
}

export interface SendInput {
  device: Device;
  contact: Contact;
  profile: SendProfile;
  items: Outgoing[];
  phone?: unknown;
  whatsappId?: unknown;
  clientReference: string | null;
  /** Whether the MAC gate applies: every free-form send with a key; templates do not have it. */
  mac: boolean;
}

/**
 * The common path of every send with an API key: forced failures, the rules, the MAC gate, then one queued
 * message per item with its lifecycle. Notes skip all that: they are stored, never sent.
 */
export function send(ctx: HandlerContext, input: SendInput): Message[] {
  const { app } = ctx;
  // `ApiKeySendAcceptor::resolve()`: a number of another workspace, before anything else of the send.
  if (!sees(ctx.workspace, input.device.workspaceId)) throw outsideWorkspace();
  const check: SendCheck = {
    device: input.device,
    contact: input.contact,
    profile: input.profile,
    phone: input.phone,
    whatsappId: input.whatsappId,
    contentHashes: input.items.map((i) => i.hash),
  };
  const forced = takeForcedFailure(app, ctx.headers, input.contact.id);
  if (forced?.mode === 'reject') throw rejection(forced.code);
  const refused = checkSend(app, check) ?? (input.mac ? macRejection(app, input.contact) : null);
  if (refused) throw refused;
  recordSend(app, check);

  return input.items.map((item) => {
    const message = createMessage(app, {
      contactId: input.contact.id,
      deviceId: input.device.id,
      own: true,
      type: item.type,
      text: item.text,
      file: item.file,
      clientReference: input.clientReference,
      templateId: item.templateId ?? null,
      options: item.options ?? null,
      viaApi: true,
      status: 'queued',
    });
    scheduleLifecycle(app, message, forced?.mode === 'fail' ? failureFor(forced.code) : null);
    return message;
  });
}

function note(ctx: HandlerContext, contact: Contact, device: Device, text: unknown, reference: string | null): HandlerResult {
  const message = createMessage(ctx.app, {
    contactId: contact.id,
    deviceId: device.id,
    own: true,
    type: 'note',
    text: text === undefined || text === null ? null : String(text),
    clientReference: reference,
    viaApi: true,
    status: null,
  });
  return ok({ warnings: [], message: publicMessage(message) });
}

const present = (value: unknown): boolean => value !== undefined && value !== null;

/** Send by phone (conversations v1.19.21): no `contact_id`, the recipient is `phone` or `whatsapp_id`. */
const byIdentity = (b: Record<string, unknown>): boolean => !present(b.contact_id);

/**
 * `SendRecipientByIdentity::assertUsable()`: without `contact_id`, `whatsapp_id` (Meta's BSUID) only with an official
 * number, never together with `phone`, and with the shape of a BSUID.
 */
function assertUsable(b: Record<string, unknown>, device: Device): void {
  if (!present(b.whatsapp_id) || !byIdentity(b)) return;
  if (device.kind !== 'cloud') {
    throw fieldError('whatsapp_id', 'whatsapp_id (el BSUID de Meta) solo se puede usar con un número oficial de WhatsApp (API Cloud). Con un número conectado por QR, indica el destinatario en phone.');
  }
  if (present(b.phone)) throw fieldError('whatsapp_id', 'Sin contact_id, indica el destinatario con phone o con whatsapp_id, no con los dos.');
  if (!isBsuid(String(b.whatsapp_id))) {
    throw fieldError('whatsapp_id', 'whatsapp_id tiene que ser el BSUID que envía Meta, por ejemplo US.13491208655302741918. Para enviar a un número de teléfono, usa phone.');
  }
}

/**
 * Text, a file (by URL, with `file_type` / `file_name`) or a menu (`options`, only by the conversation's route) to one
 * contact. `style` is the route:
 * `conversation` (`contacts/{contact}/message`) or `direct` (`send-message`). `contact` is `null` on a `send-message`
 * by phone: after the checks of the number and the file, the contact of that phone is found or created in the key's
 * workspace. With `contact_id`, the body's `phone` / `whatsapp_id` must be that contact (`recipient_mismatch`).
 */
function sendToContact(ctx: HandlerContext, given: Contact | null, style: UnsupportedStyle): HandlerResult {
  const b = body(ctx);
  const reference = clientReference(b);
  // A menu only by the conversation's route: `send-message` (`SendDirectMessageRequest`) has no `options` rule, so
  // Laravel drops it and the text goes out alone.
  const options = style === 'conversation' && Array.isArray(b.options) ? b.options : null;
  if (b.note === true && options) throw fieldError('options', 'Una nota no admite botones.');
  if (given === null) assertUsable(b, getDevice(ctx.app, b.device_id));
  if (options && typeof b.file === 'string' && b.file) {
    if (options.length > 3) throw new ApiError(422, 'media_not_allowed_with_list', 'Las listas no admiten archivos.');
    const ext = extensionOf(b.file);
    const expected = ['jpg', 'jpeg', 'png'].includes(ext)
      ? 'image'
      : ['mp4', '3gp'].includes(ext)
        ? 'video'
        : ['pdf', 'doc', 'docx', 'txt', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext)
          ? 'document'
          : null;
    if (!expected) throw fieldError('file', 'El archivo no sirve como encabezado.');
    if (b.file_type && b.file_type !== expected) throw fieldError('file_type', 'El tipo no coincide con la extensión.');
    if (b.footer) throw fieldError('footer', 'Los botones con archivo no admiten pie.');
    b.file_type = expected;
    if (expected === 'document') b.file_name ??= 'documento.' + ext;
  }
  const file = resolveFile(b, style);
  const device = getDevice(ctx.app, b.device_id);
  if (given === null && !sees(ctx.workspace, device.workspaceId)) throw outsideWorkspace();
  const contact = given ?? sendRecipient(ctx, b);
  if (b.note === true) return note(ctx, contact, device, b.text, reference);
  const text = typeof b.text === 'string' && b.text !== '' ? b.text : null;
  if (!text && !file) throw fieldError('text', 'El campo text es obligatorio cuando file no está presente.');
  if (options && file && (device.provider === 1 || contact.whatsappId?.endsWith('@lid')))
    throw new ApiError(422, 'provider_unsupported', 'Estos botones requieren un número oficial.');
  const type = options ? 'interactive' : (file?.type ?? 'text');
  const [message] = send(ctx, {
    device,
    contact,
    profile: 'free_form',
    items: [{ type, text, file: file?.file ?? null, options: options ? menuOptions(options) : null, hash: contentHash('message', text, file?.file ?? null, options) }],
    // `recipient_mismatch` (`ApiRecipientBinding`): a contact found by the body's phone is it by construction.
    phone: given === null ? undefined : b.phone,
    whatsappId: given === null ? undefined : b.whatsapp_id,
    clientReference: reference,
    mac: true,
  });
  return ok({ warnings: [], message: publicMessage(message as Message) });
}

const PLACEHOLDER = /\{\{\s*(\d+|[a-z_][a-z0-9_]*)\s*\}\}/g;

/** `{name}`, `{first_name}`, `{email}`, `{phone}` or a custom field: conversations' `ContactPlaceholderResolver`. */
const CONTACT_PLACEHOLDER = /(?<!\{)\{([^{}\r\n":,]+)\}(?!\})/g;

/** One value of a variable with the contact's data; the names of the custom fields the account does not have. */
function resolveValue(app: SandboxApp, contact: Contact, value: string, unresolved: Set<string>): string {
  return value.replace(CONTACT_PLACEHOLDER, (token, name: string) => {
    if (name === 'name') return contact.name ?? '';
    if (name === 'first_name') return (contact.name ?? '').trim().split(/\s+/)[0] ?? '';
    if (name === 'email') return contact.email ?? '';
    if (name === 'phone') return contact.phone ?? '';
    if (name.startsWith('whalink_') || name.startsWith('paylink_')) return token;
    const field = [...app.store.customFields.values()].find((f) => f.name === name || f.id === name);
    if (!field) {
      unresolved.add(name);
      return '';
    }
    return contact.customFields.get(field.id)?.value ?? '';
  });
}

/**
 * The text of a template for a contact, the way conversations fills it (`TemplateComponentResolver`): without
 * `template_variables`, each `{{n}}` takes what the template chose for it in `params.body` (`{name}` is the contact's
 * name); with `template_variables.body`, those values instead, by number (`{"1": "Lucía"}`; a list goes in order, `{{1}}`
 * first). A value can carry the contact's fields too (`"{first_name}"`). A custom field the account does not have is
 * `422 template_unresolved_placeholder`, before anything is sent; a `{{n}}` left without a value as well (production
 * sends it and Meta rejects it with 131008).
 */
function renderTemplate(app: SandboxApp, template: Template, contact: Contact, variables: unknown): string {
  let values: Record<string, unknown>;
  if (variables === undefined || variables === null) values = template.params.body;
  else if (Array.isArray(variables)) values = Object.fromEntries(variables.map((v, i) => [String(i + 1), v]));
  else values = typeof variables === 'object' ? (variables as Record<string, unknown>) : {};
  const unresolved = new Set<string>();
  const filled: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' || typeof value === 'number') filled[key] = resolveValue(app, contact, String(value), unresolved);
  }
  if (unresolved.size) {
    const placeholders = [...unresolved];
    throw new ApiError(
      422,
      'template_unresolved_placeholder',
      'No se envió: la plantilla tiene variables que se completan con campos personalizados que no existen en tu cuenta. Revisa las variables de la plantilla.',
      { placeholders: placeholders.slice(0, 20), count: placeholders.length },
    );
  }
  const missing = [...template.body.matchAll(PLACEHOLDER)].map((m) => String(m[1])).filter((n) => !filled[n]);
  if (missing.length) {
    const placeholders = [...new Set(missing)].map((n) => `{{${n}}}`);
    throw new ApiError(
      422,
      'template_unresolved_placeholder',
      'No se envió: la plantilla tiene variables que se completan con campos personalizados que no existen en tu cuenta. Revisa las variables de la plantilla.',
      { placeholders: placeholders.slice(0, 20), count: placeholders.length },
    );
  }
  return template.body.replace(PLACEHOLDER, (_, n: string) => filled[n] as string);
}

/**
 * `StoreMessageTemplateRequest::resolveOwnedDeviceOrFail()`, before the rules: `device_id` is required, and a number
 * outside the account or the key's workspace answers `422 device_not_found` (conversations' `{message, error_code}`,
 * with the `error` the gate adds).
 */
function templateDevice(ctx: HandlerContext, id: unknown): Device {
  if (id === undefined || id === null || id === '') throw fieldError('device_id', 'El campo device id es requerido.');
  const device = ctx.app.store.devices.get(asId(id));
  if (!device || !sees(ctx.workspace, device.workspaceId)) {
    throw new RawApiError(422, { error: 'validation_failed', message: 'Device not found', error_code: 'device_not_found' });
  }
  return device;
}

function getTemplate(ctx: HandlerContext, id: unknown): Template {
  const template = ctx.app.store.templates.get(asId(id));
  if (!template) throw notFound('La plantilla no existe en esta cuenta.');
  if (!sees(ctx.workspace, template.workspaceId)) throw outsideWorkspace();
  return template;
}

function sendTemplate(ctx: HandlerContext): HandlerResult {
  const b = body(ctx);
  const reference = clientReference(b);
  // A key names the recipient by `contact_id`, or by `phone` (or `whatsapp_id`) alone (conversations v1.19.21).
  if (!present(b.contact_id) && !present(b.phone) && !present(b.whatsapp_id)) {
    throw validationFailed({
      ...(present(b.contact_id) ? {} : { contact_id: ['El campo contact_id es obligatorio cuando ninguno de phone / whatsapp_id está presente.'] }),
      phone: ['El campo phone es obligatorio cuando whatsapp_id no está presente.'],
    });
  }
  // `template_not_found` goes before everything else (`MessageTemplateController`).
  // A number of another workspace answers 404 before anything else (`MessageTemplateController`, v1.19.7).
  const own = ctx.app.store.devices.get(asId(ctx.path.device));
  if (own && !sees(ctx.workspace, own.workspaceId)) throw outsideWorkspace();
  const found = ctx.app.store.templates.get(asId(ctx.path.template_id ?? ctx.path.template));
  // One of another workspace is the same `template_not_found` (v1.19.21).
  const template = found && sees(ctx.workspace, found.workspaceId) ? found : undefined;
  if (!template) throw new ApiError(404, 'template_not_found', 'No se envió: la plantilla no existe en tu cuenta. Revisa el identificador de la plantilla.');
  const device = ctx.app.store.devices.get(asId(ctx.path.device));
  // A number outside the account is refused by `ApiKeySendAcceptor`.
  if (!device) throw rejection('device_unavailable');
  if (template.deviceId !== device.id) throw new ApiError(422, 'template_waba_mismatch', 'La plantilla no pertenece al número actual');
  if (template.status !== 'APPROVED') throw fieldError('template', `La plantilla está ${template.status}: solo se envían plantillas aprobadas.`);
  assertUsable(b, device);
  const identity = byIdentity(b);
  const contactId = identity ? sendRecipient(ctx, b).id : asId(b.contact_id);
  const contact = ctx.app.store.contacts.get(contactId);
  // A contact of another workspace answers like one of another account (v1.19.21).
  if (!contact || !sees(ctx.workspace, contact.workspaceId)) throw new ApiError(404, 'not_found', 'Contact not found');
  if (!device.connected) throw rejection('device_unavailable');
  const variables = (b.template_variables as { body?: unknown } | undefined)?.body;
  // A contact found by the body's phone or whatsapp_id is it by construction: nothing to confirm.
  const phone = identity ? undefined : b.phone;
  const whatsappId = identity ? undefined : b.whatsapp_id;
  const check = checkSend(ctx.app, { device, contact, profile: 'template', phone, whatsappId, contentHashes: [] });
  if (check?.code === 'recipient_mismatch') throw check;
  const text = renderTemplate(ctx.app, template, contact, variables);
  const [message] = send(ctx, {
    device,
    contact,
    profile: 'template',
    items: [{ type: 'template', text, file: template.file, templateId: template.id, hash: contentHash('template', template.id, variables) }],
    phone,
    whatsappId,
    clientReference: reference,
    mac: false,
  });
  return ok({ warnings: [], message: publicMessage(message as Message) });
}

export const messageHandlers: HandlerTable = {
  'POST /api/v1/contacts/{contact}/message': (ctx) => sendToContact(ctx, getContact(ctx.app, ctx.path.contact, ctx.workspace), 'conversation'),

  // With `contact_id`, or by `phone` / `whatsapp_id` alone: the contact is found or created (conversations v1.19.21).
  'POST /api/v1/message/send-message': (ctx) => {
    const b = body(ctx);
    if (byIdentity(b) && !present(b.phone) && !present(b.whatsapp_id)) {
      throw fieldError('contact_id', 'El campo contact_id es obligatorio cuando ninguno de phone / whatsapp_id está presente.');
    }
    let contact: Contact | null = null;
    if (!byIdentity(b)) {
      contact = ctx.app.store.contacts.get(asId(b.contact_id)) ?? null;
      // `MessageController`: `404 not_found`, which keeps its `status: "error"`; a contact of another workspace, the same 404.
      if (!contact || !sees(ctx.workspace, contact.workspaceId)) throw new ApiError(404, 'not_found', 'Contacto no encontrado.', { status: 'error' });
    }
    if (!ctx.app.store.devices.has(asId(b.device_id))) throw new ApiError(403, 'forbidden', 'No autorizado');
    return sendToContact(ctx, contact, 'direct');
  },

  // The spec of the portal names the parameter `{template}`; conversations, `{template_id}`. Same URL.
  'POST /api/v1/devices/{device}/templates/{template}/send-template': sendTemplate,
  'POST /api/v1/devices/{device}/templates/{template_id}/send-template': sendTemplate,

  'POST /api/v1/contacts/{contact}/message/contact-card': (ctx) => {
    const contact = getContact(ctx.app, ctx.path.contact, ctx.workspace);
    const b = body(ctx);
    const reference = clientReference(b);
    const device = getDevice(ctx.app, b.device_id);
    const ids = (b.contact_card_ids as number[] | undefined) ?? [];
    const cards = ids.map((id, i) => {
      const card = ctx.app.store.contacts.get(asId(id));
      if (!card) throw fieldError(`contact_card_ids.${i}`, `El valor seleccionado en contact_card_ids.${i} no es válido.`);
      return card;
    });
    const messages = send(ctx, {
      device,
      contact,
      profile: 'free_form',
      items: cards.map((card) => ({ type: 'contact', text: card.name, file: null, hash: contentHash('card', card.id) })),
      clientReference: reference,
      mac: true,
    });
    return ok({ messages: messages.map(publicMessage) });
  },

  'POST /api/v1/contacts/{contact}/messages/{message}/forward': (ctx) => {
    const origin = getContact(ctx.app, ctx.path.contact, ctx.workspace);
    const source = ctx.app.store.messages.get(asId(ctx.path.message));
    if (!source || source.contactId !== origin.id) throw objectNotFound();
    const b = body(ctx);
    const reference = clientReference(b);
    const targets = (b.targets as { contact_id: number; device_id: number }[] | undefined) ?? [];
    const resolved = targets.map((t, i) => {
      const contact = ctx.app.store.contacts.get(asId(t.contact_id));
      if (!contact) throw fieldError(`targets.${i}.contact_id`, `El valor seleccionado en targets.${i}.contact_id no es válido.`);
      return { contact, device: getDevice(ctx.app, t.device_id, `targets.${i}.device_id`) };
    });
    // Every destination passes the rules before anything is registered: the forward is all or nothing.
    for (const { contact, device } of resolved) {
      const refused = checkSend(ctx.app, { device, contact, profile: 'free_form', contentHashes: [contentHash('forward', source.id)] });
      if (refused) throw refused;
    }
    return ok(
      resolved.map(({ contact, device }) => {
        // The MAC lockout is not a 429 here: that destination comes back `blocked` (`ForwardMessageAction`).
        const mac = macRejection(ctx.app, contact);
        if (mac) return { contact_id: contact.id, mode: 'native', status: 'blocked', reason: mac.code, message: null };
        const [message] = send(ctx, {
          device,
          contact,
          profile: 'free_form',
          items: [{ type: source.type, text: source.text, file: source.file, hash: contentHash('forward', source.id) }],
          clientReference: reference,
          mac: false,
        });
        return { contact_id: contact.id, mode: 'native', status: 'queued', reason: null, message: publicMessage(message as Message) };
      }),
    );
  },

  'PUT /api/v1/contacts/{contact}/messages/{message}/reaction': (ctx) => {
    const contact = getContact(ctx.app, ctx.path.contact, ctx.workspace);
    const message = ctx.app.store.messages.get(asId(ctx.path.message));
    if (!message || message.contactId !== contact.id) throw objectNotFound();
    message.reactions = [...message.reactions.filter((r) => !r.own), { emoji: String(body(ctx).emoji), own: true }];
    return { status: 202 };
  },

  'DELETE /api/v1/contacts/{contact}/messages/{message}/reaction': (ctx) => {
    const contact = getContact(ctx.app, ctx.path.contact, ctx.workspace);
    const message = ctx.app.store.messages.get(asId(ctx.path.message));
    if (!message || message.contactId !== contact.id) throw objectNotFound();
    message.reactions = message.reactions.filter((r) => !r.own);
    return { status: 202 };
  },

  'GET /api/v1/contacts/{contactId}/messages': (ctx) => {
    const contact = ctx.app.store.contacts.get(asId(ctx.path.contactId));
    if (!contact || !sees(ctx.workspace, contact.workspaceId)) throw new ApiError(404, 'not_found', 'Contacto no encontrado.');
    const since = ctx.query.updated_since ? new Date(String(ctx.query.updated_since)) : null;
    const list = ctx.app.store
      .contactMessages(contact.id)
      .filter((m) => !since || Number.isNaN(since.getTime()) || m.updatedAt >= since)
      .reverse();
    return ok(cursorPaginate(list, listContext(ctx), (m) => historyMessage(ctx.app.store, m)));
  },

  // One message by id (`ShowMessageController`): every refusal is the same 404.
  'GET /api/v1/contacts/{contact}/messages/{message}': (ctx) => {
    const contact = ctx.app.store.contacts.get(asId(ctx.path.contact));
    if (contact && !sees(ctx.workspace, contact.workspaceId)) throw outsideWorkspace();
    const message = ctx.app.store.messages.get(asId(ctx.path.message));
    if (!contact || !message || message.contactId !== contact.id) throw objectNotFound();
    return ok({ ...publicMessage(message), ...(message.deletedAt ? { status: 'deleted' } : {}), pricing: null });
  },

  // --- templates --------------------------------------------------------------------------------------------

  'GET /api/v1/templates': (ctx) => {
    const q = ctx.query;
    const list = [...ctx.app.store.templates.values()]
      .filter(
        (t) =>
          sees(ctx.workspace, t.workspaceId) &&
          (!q.name || t.name.includes(String(q.name))) &&
          (!q.uid || t.uid === String(q.uid)) &&
          (!q.status || t.status === q.status) &&
          (!q.category || t.category === q.category) &&
          (!q.language_code || t.languageCode === q.language_code) &&
          (!q.type || t.type === q.type) &&
          (q.deviceId === undefined || q.deviceId === null || t.deviceId === asId(q.deviceId)),
      );
    // Ids are opaque: the order of creation is the order of the store.
    if (q.orderByMethod !== 'asc') list.reverse();
    return ok(paginate(list, listContext(ctx), (t) => templateResource(t, q.deviceId === undefined ? undefined : asId(q.deviceId))));
  },

  // conversations `StoreMessageTemplateRequest`: the number first (`device_id`, required, a number of the key's
  // workspace), then the rules, every one at once: `file` unless `type` is `text`, and a field and a sample for every
  // `{{n}}` of `body` in `params` (`TemplateParamsComplete`). `201` with the template, `PENDING`.
  'POST /api/v1/templates': (ctx) => {
    const b = body(ctx);
    const { app } = ctx;
    const device = templateDevice(ctx, b.device_id);
    if (b.category === 'AUTHENTICATION') {
      const buttons = (b.buttons ?? []) as Record<string, unknown>[];
      if (
        b.body ||
        buttons.length !== 1 ||
        !(buttons[0]?.type === 'COPY_CODE' || (buttons[0]?.type === 'OTP' && buttons[0]?.otp_type === 'COPY_CODE'))
      )
        throw fieldError('buttons', 'Se requiere un botón para copiar el código, sin texto propio.');
      b.body = '{{1}} es tu código de verificación.';
      b.type = 'default';
    }
    if (b.carousel && b.category !== 'MARKETING') throw fieldError('carousel', 'El carrusel requiere una plantilla de marketing.');
    b.type ??= 'default';
    const errors = b.category === 'AUTHENTICATION' ? {} : { ...templateFileErrors(b.type, b.file), ...templateParamsErrors(b.body, b.params) };
    if (Object.keys(errors).length) throw validationFailed(errors);
    // Not a rule of conversations: Meta refuses such a name after the 201 (the template ends REJECTED). The sandbox
    // refuses it at once.
    if (!/^[a-z0-9_]+$/.test(String(b.name))) throw fieldError('name', 'El nombre solo puede tener minúsculas, números y guiones bajos.');
    const now = new Date();
    const id = app.store.ids.template.next();
    const template: Template = {
      id,
      workspaceId: ctx.workspace.id,
      uid: String(1_000_000_000 + id),
      name: String(b.name),
      body: String(b.body ?? ''),
      carousel: b.carousel,
      parameterFormat: b.parameter_format === 'named' ? 'named' : 'positional',
      header: typeof b.header === 'string' ? b.header : null,
      footer: typeof b.footer === 'string' ? b.footer : null,
      category: String(b.category),
      type: String(b.type),
      status: 'PENDING',
      languageCode: String(b.language_code),
      deviceId: device.id,
      file: typeof b.file === 'string' ? b.file : null,
      params: canonicalParams(b.params),
      buttons: Array.isArray(b.buttons) ? (b.buttons as Template['buttons']) : null,
      rejectionReason: null,
      createdAt: now,
      updatedAt: now,
    };
    app.store.templates.set(id, template);
    const generation = app.generation;
    if (device.kind !== 'cloud') {
      // `TemplateCreateRequestJob`: a number without a WhatsApp Business account (a QR one) ends the template
      // REJECTED right after the 201, with this observation and without `template.status_changed`.
      app.scheduler.after(0, () => {
        if (generation !== app.generation || app.store.templates.get(id) !== template || template.status !== 'PENDING') return;
        template.status = 'REJECTED';
        template.rejectionReason = 'El dispositivo no tiene WABA ID configurado.';
        template.updatedAt = new Date();
      });
      return ok(templateResource(template), 201);
    }
    const seconds = app.config.templateApprovalSeconds;
    if (seconds !== null) {
      app.scheduler.after(seconds * 1000, () => {
        if (generation === app.generation && app.store.templates.get(id) === template && template.status === 'PENDING') {
          setTemplateStatus(app, template, 'APPROVED', null);
        }
      });
    }
    return ok(templateResource(template), 201);
  },

  'GET /api/v1/templates/{template}': (ctx) => ok(templateResource(getTemplate(ctx, ctx.path.template))),

  'PUT /api/v1/templates/{template}': (ctx) => {
    const template = getTemplate(ctx, ctx.path.template);
    const b = body(ctx);
    // `UpdateMessageTemplateRequest`: the same `file` and `params` rules as creating it, then the number.
    const errors = { ...templateFileErrors(b.type, b.file), ...templateParamsErrors(b.body, b.params) };
    if (Object.keys(errors).length) throw validationFailed(errors);
    getDevice(ctx.app, b.device_id);
    template.category = String(b.category);
    template.type = String(b.type);
    template.body = String(b.body);
    if ('header' in b) template.header = typeof b.header === 'string' ? b.header : null;
    if ('footer' in b) template.footer = typeof b.footer === 'string' ? b.footer : null;
    if ('params' in b) template.params = canonicalParams(b.params);
    if ('buttons' in b) template.buttons = Array.isArray(b.buttons) ? (b.buttons as Template['buttons']) : null;
    template.updatedAt = new Date();
    return noContent();
  },

  'GET /api/v1/templates/{template}/quick-reply-buttons': (ctx) => {
    const template = getTemplate(ctx, ctx.path.template);
    return ok({ data: (template.buttons ?? []).filter((b) => b.type === 'QUICK_REPLY').map((b) => ({ text: b.text ?? '' })) });
  },

  // Bring the templates the number has in Meta (conversations v1.19.37 `MessageTemplateController::sync`). Nothing goes
  // to Meta: an official number answers that it finished (its templates are already the sandbox's), a QR one that it
  // has none, and a number outside the account or the key's workspace, conversations' 404.
  'POST /api/v1/devices/{device}/templates': (ctx) => {
    const device = ctx.app.store.devices.get(asId(ctx.path.device));
    if (!device || !sees(ctx.workspace, device.workspaceId)) throw objectNotFound();
    if (device.kind !== 'cloud') {
      throw new ApiError(
        422,
        'number_not_connected_to_meta',
        'Este número no tiene plantillas de Meta que sincronizar: está conectado por QR o no tiene una cuenta de WhatsApp Business o credenciales válidas en Meta.',
      );
    }
    if (ctx.body) return messageHandlers['POST /api/v1/templates']!({ ...ctx, body: { ...body(ctx), device_id: device.id } });
    return { status: 202, body: { status: 'completed' } };
  },

  'DELETE /api/v1/devices/{device}/templates/{template}': (ctx) => {
    const template = getTemplate(ctx, ctx.path.template);
    if (template.deviceId !== asId(ctx.path.device)) throw notFound('La plantilla no es de este número.');
    ctx.app.store.templates.delete(template.id);
    return noContent();
  },
};

/**
 * Meta's review changes a template's status (conversations `TemplateStatusJob`) and emits `template.status_changed`.
 * The event's `reason` is `null`, as production sends it for a review: it only carries one for a rejection reported
 * when the template was created (`TemplateStatusObservationJob`), which the sandbox does not have. The reason given
 * here stays in the template's `observation`.
 */
export function setTemplateStatus(app: SandboxApp, template: Template, status: Template['status'], reason: string | null): void {
  const previous = template.status;
  if (previous === status) return;
  template.status = status;
  template.rejectionReason = reason;
  template.updatedAt = new Date();
  app.webhooks.emit(
    'template.status_changed',
    { template: { id: template.id, uid: template.uid, name: template.name, category: template.category }, previous_status: previous, status, reason: null },
    { workspaceId: template.workspaceId },
  );
}
