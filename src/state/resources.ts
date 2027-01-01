/**
 * The public shape of each object, as the domains' Laravel resources write them (keys, order, date formats).
 */
import { createHash } from 'node:crypto';
import type { TemplateParams } from '../messaging/template-params.js';
import { fixedId, iso8601, isoSeconds, laravelJson, sqlDateTime } from '../util.js';
import type { ConnectLink, Connection, Contact, CustomField, Delivery, Device, Message, Store, Subscription, Tag, Template } from './store.js';

/**
 * The account the sandbox imitates. REST resources carry it in `user_id`, which a key reads as an opaque id (`usr_`,
 * `KeyPublicIds::NAMES`); events never do.
 */
export const ACCOUNT_USER_ID = fixedId('usr', 'Sandbox0Cuenta');

const MESSAGE_TYPE_INT: Record<string, number> = {
  text: 0,
  image: 1,
  video: 2,
  document: 3,
  sticker: 4,
  contact: 5,
  audio: 6,
  note: 7,
  action: 8,
  interactive: 10,
  location: 11,
  button: 15,
  template: 16,
  option_list: 18,
  template_button_reply: 19,
};

/** MessageStatusEnum of conversations: the number the history shows. */
function statusInt(message: Message, device: Device | undefined): number | null {
  switch (message.status) {
    case 'queued':
      return 4;
    case 'sent':
      return 0;
    case 'delivered':
      // Official numbers say DELIVERED; QR ones, RECEIVED (both are "delivered" in the event).
      return device?.kind === 'qr' ? 1 : 10;
    case 'read':
      return 2;
    case 'failed':
      return 9;
    default:
      return message.own ? null : 1;
  }
}

/**
 * conversations `ContactResource`. The detail (`show`, `ContactController::show`) also carries `opted_out`,
 * `follow_up_date` and `name_mismatch` (`null`: no pending alert). `ai_assistant_email` and `account_main_email` are
 * the panel's only: a key never gets them.
 */
export function contactResource(store: Store, contact: Contact, mode: 'list' | 'show' = 'list'): Record<string, unknown> {
  const show = mode === 'show';
  const messages = store.contactMessages(contact.id).reverse();
  const last = messages[0];
  return {
    id: contact.id,
    // `?? ''`, like conversations: a contact without a name, an email, a phone, a WhatsApp id or a photo has `""`.
    name: contact.name ?? '',
    email: contact.email ?? '',
    phone: contact.phone ?? '',
    whatsapp_id: contact.whatsappId ?? '',
    whatsapp_username: null,
    has_phone: Boolean(contact.phone),
    country_code: '',
    status: contact.status,
    external_keys: [],
    previous_phone: null,
    image: contact.image ?? '',
    notes: contact.notes,
    custom_fields: [...contact.customFields.entries()].flatMap(([id, value]) => {
      const field = store.customFields.get(id);
      return field ? [contactCustomFieldResource(store, field, value.value, value)] : [];
    }),
    created_at: laravelJson(contact.createdAt),
    active_conversation: contact.activeConversation ? 1 : 0,
    favorite: contact.favorite ? 1 : 0,
    unread_messages: contact.unreadMessages,
    manually_unread: contact.manuallyUnread,
    // Only when the contact has a last message (`has_last_message`): without one the key is not there.
    ...(last
      ? {
          last_message: {
            text: last.text ?? '',
            file: last.file ?? '',
            date: sqlDateTime(last.createdAt),
            type: String(MESSAGE_TYPE_INT[last.type] ?? 0),
            own: last.own ? '1' : '0',
            deleted_at: null,
            deleted_scope: null,
          },
        }
      : {}),
    device_id: contact.deviceId,
    adviser_id: contact.adviserId,
    paused_at: contact.pausedAt ? laravelJson(contact.pausedAt) : null,
    mac_date: null,
    ai_assistant_name: null,
    ...(show ? { opted_out: false } : {}),
    // `stage_since` and `is_stagnant` only come in a stages board's listing of contacts, which the sandbox answers
    // with the shape of the spec.
    ...(show ? { follow_up_date: null } : {}),
    lead_score: {
      score: 0,
      signals_count: 0,
      category: 'insufficient_data',
      confidence: 'low',
      disqualified: false,
      disqualified_at: null,
      updated_at: null,
    },
    ...(show ? { name_mismatch: null } : {}),
  };
}

/**
 * One row of `GET /api/v1/conversations` (conversations `ConversationController::index`): not a contact resource but
 * the raw row the listing builds, the contact's columns (`contact_*`, `unread_messages`, `adviser_id`, `last_device_id`…)
 * plus the computed ones (`is_mac_inactive`, `has_mac`, `tag_ids`, `lead_score`, `manually_unread`,
 * `meta_window_inbounds`) and then the columns of the last message: **`id` is the last message's (`msg_…`), the
 * contact is `contact_id`**. Database values as they are: `0`/`1`, `Y-m-d H:i:s` dates and `null`, not `''`.
 * `country_code` is `null` (the sandbox does not derive it from the phone) and `lead_score` too (no lead scoring).
 */
export function conversationRow(store: Store, contact: Contact): Record<string, unknown> {
  const last = store.contactMessages(contact.id).reverse()[0];
  const device = last?.deviceId ? store.devices.get(last.deviceId) : undefined;
  const at = (date: Date | undefined): string | null => (date ? sqlDateTime(date) : null);
  const reached = (status: Message['status'], ...after: Message['status'][]): boolean => status !== null && after.includes(status);
  // `contact_meta_window_inbounds`: the last inbound per official number, the 24-hour window's start.
  const inbounds = [...store.devices.values()]
    .filter((d) => d.kind === 'cloud')
    .flatMap((d) => {
      const date = store.lastInbound.get(`${contact.id}:${d.id}`);
      return date ? [{ device_id: d.id, last_inbound_at: iso8601(date) }] : [];
    });
  return {
    contact_id: contact.id,
    contact_name: contact.name,
    contact_phone: contact.phone,
    contact_whatsapp_id: contact.whatsappId,
    contact_email: contact.email,
    contact_image: contact.image,
    country_code: null,
    unread_messages: contact.unreadMessages,
    contact_active_conversation: contact.activeConversation ? 1 : 0,
    contact_favorite: contact.favorite ? 1 : 0,
    contact_custom_fields: null,
    contact_notes: contact.notes,
    adviser_id: contact.adviserId,
    user_id: ACCOUNT_USER_ID,
    last_message_time: at(last?.createdAt),
    paused_at: at(contact.pausedAt ?? undefined),
    last_device_id: last?.deviceId ?? contact.deviceId,
    contact_whatsapp_username: null,
    // MAC_PER_CONTACT_ENFORCEMENT is on in production since 21-10.
    is_mac_inactive: store.mac.inactiveContacts.has(contact.id),
    mac_date: null,
    has_mac: 0,
    tag_ids: [...contact.tags.keys()],
    lead_score: null,
    manually_unread: contact.manuallyUnread,
    meta_window_inbounds: inbounds,
    id: last?.id ?? null,
    uid: last?.uid ?? null,
    text: last ? last.text : null,
    file: last ? last.file : null,
    own: last ? (last.own ? 1 : 0) : null,
    status: last ? statusInt(last, device) : null,
    error_code: last?.error?.code ?? null,
    chat_id: last && contact.phone ? `${contact.phone}@c.us` : null,
    time: at(last?.createdAt),
    info: null,
    delivered_at: last && reached(last.status, 'delivered', 'read') ? at(last.updatedAt) : null,
    viewed_at: last && reached(last.status, 'read') ? at(last.updatedAt) : null,
    type: last ? (MESSAGE_TYPE_INT[last.type] ?? 0) : null,
    content: null,
    origin: last ? (last.own ? 1 : null) : null,
    device_id: last?.deviceId ?? null,
    group_id: null,
    created_at: at(last?.createdAt),
    updated_at: at(last?.updatedAt),
    origin_id: null,
    reference_message_uid: null,
    forwarded: last ? 0 : null,
    deleted_at: null,
    deleted_scope: null,
    file_original_name: null,
  };
}

export function contactCount(store: Store, predicate: (c: Contact) => boolean): number {
  let n = 0;
  for (const contact of store.contacts.values()) if (predicate(contact)) n++;
  return n;
}

export function tagResource(store: Store, tag: Tag): Record<string, unknown> {
  return {
    id: tag.id,
    name: tag.name,
    description: tag.description,
    color: tag.color,
    // `OptOutTag::isReserved`: the sandbox has no reserved tag.
    is_system: false,
    created_at: laravelJson(tag.createdAt),
    updated_at: laravelJson(tag.updatedAt),
    contact_count: contactCount(store, (c) => c.tags.has(tag.id)),
  };
}

export function contactTagResource(store: Store, tag: Tag, assignedAt: Date): Record<string, unknown> {
  return {
    ...tagResource(store, tag),
    contact_count: contactCount(store, (c) => c.tags.has(tag.id)),
    assigned_at: laravelJson(assignedAt),
    last_updated: laravelJson(assignedAt),
  };
}

export function customFieldResource(store: Store, field: CustomField): Record<string, unknown> {
  return {
    id: field.id,
    name: field.name,
    type: field.type,
    description: field.description,
    contact_count: contactCount(store, (c) => c.customFields.has(field.id)),
    created_at: laravelJson(field.createdAt),
  };
}

export function contactCustomFieldResource(
  store: Store,
  field: CustomField,
  value: string,
  dates: { createdAt: Date; updatedAt: Date },
): Record<string, unknown> {
  return {
    id: field.id,
    name: field.name,
    description: field.description,
    // The model casts `type` to `CustomFieldTypeEnum`: an integer.
    type: field.type,
    value,
    created_at: laravelJson(dates.createdAt),
    updated_at: laravelJson(dates.updatedAt),
    contact_count: String(contactCount(store, (c) => c.customFields.has(field.id))),
  };
}

/** The canonical `params` (`TemplateParams`) as PHP writes them: a map without keys is `[]`. */
function phpParams(params: TemplateParams): Record<string, unknown> {
  const map = (m: Record<string, string>): Record<string, string> | [] => (Object.keys(m).length ? { ...m } : []);
  return { body: map(params.body), samples: { body: map(params.samples.body) } };
}

export function templateResource(template: Template, currentDeviceId?: string): Record<string, unknown> {
  return {
    status_updated_at: null,
    similarity_state: null,
    source: null,
    is_auto_generated: false,
    carousel: template.carousel,
    parameter_format: template.parameterFormat ?? 'positional',
    rejected_reason: template.rejectionReason ?? null,
    components_hash: createHash('sha256')
      .update(
        JSON.stringify([template.category, template.languageCode, template.type, template.header, template.body, template.footer, template.buttons]),
      )
      .digest('hex'),
    id: template.id,
    name: template.name,
    text: template.body,
    header: template.header ?? '',
    footer: template.footer ?? '',
    observation: template.rejectionReason ?? '',
    uid: template.uid,
    category: template.category,
    type: template.type,
    status: template.status,
    language_code: template.languageCode,
    upload_session_id: '',
    header_handle: '',
    file: template.file ?? '',
    params: template.category === 'AUTHENTICATION' ? [] : phpParams(template.params),
    buttons: template.buttons ?? [],
    user_id: ACCOUNT_USER_ID,
    device_id: template.deviceId,
    created_at: laravelJson(template.createdAt),
    recategorized_at: null,
    quick_reply_buttons: (template.buttons ?? []).filter((b) => b.type === 'QUICK_REPLY').map((b) => b.text ?? ''),
    waba_id: '100000000000001',
    belongs_to_current_device: currentDeviceId === undefined ? true : template.deviceId === currentDeviceId,
    // conversations v1.19.7: the quality of Meta, which the sandbox's templates do not have.
    quality_score: null,
    quality_updated_at: null,
    quality: template.status === 'APPROVED' || template.status === 'PAUSED' ? 'UNKNOWN' : 'NOT_APPLICABLE',
    available: template.status !== 'PAUSED' && template.status !== 'DISABLED',
  };
}

/** accounts `DeviceCapabilities::forDevice`: what the public API can do with a number, per provider. */
const MESSAGES_QR = { text: true, media: true, buttons: true, lists: true, templates: false, location: true, voice_note: true, polls: true, events: true, contact_card: true, reactions: true };
const MESSAGES_CLOUD = { text: true, media: true, buttons: true, lists: true, templates: true, location: true, voice_note: true, polls: false, events: false, contact_card: true, reactions: false };
const GROUPS_QR = { create: true, add_participants: 'direct', remove_participants: true, admins: true, photo: true, settings: true, invite_link: true, send: true, join_requests: false };
/** Official numbers without communities' `cloud_api_groups` beta (the sandbox account does not have it). */
const GROUPS_NONE = { create: false, add_participants: false, remove_participants: false, admins: false, photo: false, settings: false, invite_link: false, send: false, join_requests: false };

export function deviceCapabilities(device: Device): Record<string, unknown> {
  const cloud = device.kind === 'cloud';
  return {
    channel_type: cloud ? 'whatsapp_official' : 'whatsapp_qr',
    window: cloud ? { applies: true, hours: 24 } : { applies: false },
    recipient: { kinds: cloud ? ['phone', 'whatsapp_bsuid'] : ['phone'] },
    limits: { text_max_bytes: null, media_max_mb: null },
    messages: { ...(cloud ? MESSAGES_CLOUD : MESSAGES_QR) },
    groups: { ...(cloud ? GROUPS_NONE : GROUPS_QR) },
    statuses: ['sent', 'delivered', 'read', 'failed'],
  };
}

/** accounts `DeviceHealthSummaryBuilder`: `null` for any number that is not of Meta. */
function deviceHealth(device: Device): Record<string, unknown> | null {
  if (device.kind !== 'cloud') return null;
  return {
    state: device.health ?? 'unknown',
    reason: null,
    reason_truncated: false,
    reason_key: null,
    quality_level: 'high',
    name_state: 'approved',
    messaging_limit_tier: 'TIER_1K',
    messaging_limit_per_day: 1000,
    last_fetched_at: iso8601(device.createdAt),
    stale: false,
    // Meta's approved display name and the status of the phone number, lower case (`DeviceHealthSummaryBuilder`).
    verified_name: device.alias,
    meta_status: device.connected ? 'connected' : 'disconnected',
  };
}

/** Contract A3 `device.connection`: `qr`, `coexistence` or `dedicated`. */
export function deviceConnection(device: Device): Connection {
  if (device.kind === 'qr') return 'qr';
  return device.coexistence ? 'coexistence' : 'dedicated';
}

/**
 * accounts v1.5.97 `DeviceResource`, in its order. A number created by QR has no phone until it is scanned: `number` is
 * empty and `normalized_number` is `null`, as the resource documents. With a key the caller is the owner, so every
 * one of `abilities` is `true`; nobody of a team connected the sandbox's numbers (`connected_by_*` is `null`), and none
 * is overloaded.
 */
export function deviceResource(device: Device): Record<string, unknown> {
  return {
    id: device.id,
    alias: device.alias,
    image: '',
    color: device.kind === 'cloud' ? '#25D366' : '#128C7E',
    number: device.number ?? '',
    normalized_number: device.number,
    first_conecction_at: device.firstConnectedAt ? laravelJson(device.firstConnectedAt) : null,
    user_id: ACCOUNT_USER_ID,
    provider: device.provider,
    waba_id: device.wabaId ?? '',
    // Meta's phone number id: an official number's, `null` on a QR one.
    phone_number_id: device.kind === 'cloud' ? device.phoneNumberId : null,
    whatsapp_username: null,
    is_business: device.kind === 'cloud' ? 1 : 0,
    connected: device.connected ? 1 : 0,
    active: 1,
    health: deviceHealth(device),
    platform: 'whatsapp',
    channel_type: device.provider === 2 ? 'whatsapp_official' : 'whatsapp_qr',
    has_session: device.connected,
    number_key: device.number,
    number_key_confirmed: device.number !== null,
    is_coexistence: device.coexistence,
    slot_state: 'held',
    pool_suspended: false,
    pool_suspension_reason: null,
    pool_keep: false,
    qr_allowed: device.kind === 'qr',
    can_change_to_meta: false,
    connected_by_user_id: null,
    connected_by_name: null,
    abilities: { connect: true, disconnect: true, delete: true, update: true },
    capabilities: deviceCapabilities(device),
    connection: deviceConnection(device),
    external_reference: device.externalReference,
    overloaded: false,
    overloaded_computed_at: null,
    overloaded_groups_count: null,
    overloaded_one_to_one_count: null,
    overloaded_has_pending_broadcast: false,
    overloaded_has_active_flow: false,
    overloaded_has_active_ai_agent: false,
    overloaded_alert_level: 'none',
    overloaded_dismissed_at: null,
    sync_all_groups: false,
  };
}

/** The `device` of every `device.*` event (contract A3): never the account. */
export function eventDevice(device: Device): Record<string, unknown> {
  return {
    id: device.id,
    name: device.alias,
    number: device.number,
    connection: deviceConnection(device),
    external_reference: device.externalReference,
  };
}

/** The sign-up link of contract A1: `url` has the token only in the create answer, `null` afterwards. */
export function connectLinkResource(link: ConnectLink, url: string | null = null): Record<string, unknown> {
  return {
    id: link.id,
    type: link.type,
    status: link.status,
    url,
    expires_at: iso8601(link.expiresAt),
    allowed_connection_types: link.allowedConnectionTypes,
    provision_us_number: link.provisionUsNumber,
    country: link.country,
    device_id: link.deviceId,
    external_reference: link.externalReference,
    return_url: link.returnUrl,
    error_code: link.errorCode,
    created_at: iso8601(link.createdAt),
    completed_at: link.completedAt ? iso8601(link.completedAt) : null,
  };
}

/** The ten keys of the public message (conversations feat/envio-devuelve-id, `PublicMessageResource`). */
export function publicMessage(message: Message): Record<string, unknown> {
  return {
    id: message.id,
    contact_id: message.contactId,
    device_id: message.deviceId,
    chat_id: message.to ? message.to + '@c.us' : null,
    to: message.own && message.to && message.type !== 'note' ? '+' + message.to : null,
    channel_type: message.channel ?? null,
    identifier: null,
    batch_id: null,
    origin_name: message.own ? (message.viaApi ? 'api' : 'panel') : 'contact',
    origin_detail: null,
    edited_at: message.editedAt?.toISOString() ?? null,
    pinned: (message.pinUntil ?? 0) > Date.now(),
    direction: message.own ? 'outbound' : 'inbound',
    type: message.type,
    status: message.status,
    error: message.status === 'failed' ? (message.error ?? { code: null, title: null, reason: null }) : null,
    client_reference: message.clientReference,
    created_at: isoSeconds(message.createdAt),
    updated_at: isoSeconds(message.updatedAt),
  };
}

/** One row of `GET /api/v1/contacts/{contactId}/messages` (conversations `MessageResource`). */
export function historyMessage(store: Store, message: Message): Record<string, unknown> {
  const contact = store.contacts.get(message.contactId);
  const device = message.deviceId === null ? undefined : store.devices.get(message.deviceId);
  return {
    chat_id: contact?.phone ? `${contact.phone}@c.us` : '',
    contact_id: message.contactId,
    content: message.content ?? '',
    device_id: message.deviceId ?? '',
    error_code: message.error?.code === null || message.error?.code === undefined ? '' : String(message.error.code),
    file: message.file ?? '',
    forwarded: 0,
    group_id: '',
    id: message.id,
    origin: message.own ? 1 : '',
    origin_id: '',
    own: message.own ? 1 : 0,
    reference_message: null,
    reference_message_uid: null,
    is_quotable: message.status !== 'queued' && message.status !== 'failed',
    status: statusInt(message, device),
    temporal_uuid: '',
    text: message.text ?? '',
    time: sqlDateTime(message.createdAt),
    type: MESSAGE_TYPE_INT[message.type] ?? 0,
    uid: message.uid,
    info: '',
    user_id: ACCOUNT_USER_ID,
    status_name: message.status,
    type_name: message.type,
    origin_name: message.own ? (message.viaApi ? 'api' : 'panel') : 'contact',
    origin_detail: null,
    deleted_at: message.deletedAt?.toISOString() ?? null,
    deleted_scope: message.deletedAt ? message.deletedScope : null,
    deleted_by: null,
    edited_at: message.editedAt?.toISOString() ?? null,
    reactions: message.reactions.map((r) => ({ emoji: r.emoji, own: r.own })),
    file_original_name: null,
    client_reference: message.clientReference,
  };
}

/** accounts `WebhookSubscriptionResource`: never the secret. */
export function subscriptionResource(subscription: Subscription): Record<string, unknown> {
  return {
    id: subscription.id,
    url: subscription.url,
    description: subscription.description,
    events: [...subscription.events],
    disabled_at: null,
    last_failure: null,
    delivery: { mode: 'single' },
    ordering: { mode: 'none' },
    failure_policy: { mode: 'consecutive', consecutive_failures: 5 },
    filters: { ...subscription.filters },
    status: subscription.status,
    disabled_reason: subscription.disabledReason,
    last_delivery_at: subscription.lastDeliveryAt ? iso8601(subscription.lastDeliveryAt) : null,
    last_success_at: subscription.lastSuccessAt ? iso8601(subscription.lastSuccessAt) : null,
    secret_rotated_at: subscription.secretRotatedAt ? iso8601(subscription.secretRotatedAt) : null,
    created_at: iso8601(subscription.createdAt),
    updated_at: iso8601(subscription.updatedAt),
    migration: null,
  };
}

/** accounts `WebhookSubscriptionCreatedResource`: the only answer (with the rotation) that carries the secret. */
export function subscriptionWithSecret(subscription: Subscription): Record<string, unknown> {
  return {
    ...subscriptionResource(subscription),
    secret: subscription.secret,
    secret_notice: 'Guarda este secreto ahora: es la única vez que se muestra. Con él validas la firma del header de cada entrega.',
  };
}

/** accounts `WebhookSubscriptionDeliveryResource`. */
export function deliveryResource(delivery: Delivery): Record<string, unknown> {
  return {
    id: delivery.id,
    event_id: delivery.eventId,
    event_type: delivery.eventType,
    attempt: delivery.attempt,
    url: delivery.url,
    response_status: delivery.responseStatus,
    succeeded: delivery.succeeded,
    error: delivery.error,
    duration_ms: delivery.durationMs,
    attempted_at: iso8601(delivery.attemptedAt),
  };
}
