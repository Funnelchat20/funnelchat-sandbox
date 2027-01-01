import { randomBytes } from 'node:crypto';
import { body, ok, type HandlerContext, type HandlerTable } from '../http/context.js';
import { ApiError, fieldError } from '../http/errors.js';
import { deleteDevice } from '../numbers/numbers.js';
import { deref, spec, type Schema } from '../openapi/spec.js';
import type { Device } from '../state/store.js';
import { sees } from '../state/workspaces.js';
import { isRecord } from '../util.js';
import { deviceOf } from './devices.js';

// The published PATCH description permits null and [] to clear QR fields, although
// the common request schema describes the official number's stricter rules.
const businessSchema = spec.components.schemas.UpdateDeviceBusinessProfileRequest!;
const businessFields = businessSchema.properties as Record<string, Schema>;
const qrBusinessSchema = {
  ...businessSchema,
  properties: {
    ...businessFields,
    ...Object.fromEntries(['email', 'description', 'address'].map(key => [key, { ...businessFields[key], type: ['string', 'null'] }])),
    websites: { ...businessFields.websites, minItems: 0 },
  },
};

// These JSON lists must not be coerced from a single string (especially a destructive batch).
// The domain also has specific errors for maxItems, before the generic schema validator runs.
export function deviceBodySchema(route: string, value: unknown, schema: Schema | undefined, ctx: Pick<HandlerContext, 'app' | 'workspace'>, id?: string) {
  if (!Object.hasOwn(deviceSettingsHandlers, route) || !isRecord(value) || !schema) return schema;
  const device = id ? deviceOf(ctx, id) : undefined;
  const properties = deref(schema)?.properties as Record<string, Schema>;
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(properties, key)) throw fieldError(key, 'Campo desconocido.');
    const rule = properties[key]!;
    if (rule.type === 'array' && !Array.isArray(item)) throw fieldError(key, 'Se requiere una lista.');
    if (rule.type === 'boolean' && typeof item !== 'boolean') throw fieldError(key, 'Se requiere un booleano.');
    if (Array.isArray(item) && item.length > Number(rule.maxItems) && (key === 'phones' || key === 'device_ids')) {
      throw new ApiError(422, key === 'phones' ? 'too_many_phones' : 'too_many_ids', 'La lista supera el límite.', {
        next_step: `Divide la lista en lotes de hasta ${rule.maxItems}.`,
      });
    }
  }
  return route === 'PATCH /api/v1/devices/{device}/business-profile' && device?.kind === 'qr' ? qrBusinessSchema : schema;
}

function qrDevice(ctx: HandlerContext, d = deviceOf(ctx, ctx.path.device)): Device {
  if (d.kind !== 'qr') {
    const extra = ctx.op.key === 'deviceBusinessProfile.categories' ? { fields: ['categories'] } : { next_step: 'Usa un número por QR.' };
    throw new ApiError(422, 'provider_unsupported', 'Esta acción solo aplica a números por QR.', extra);
  }
  return d;
}

const categories = [
  { id: '629412378414563', label: 'APPAREL', name: 'Ropa y accesorios' },
  { id: '181532175202475', label: 'KIDS_APPAREL', name: 'Ropa para niños' },
];

function businessProfile(d: Device) {
  const qr = d.kind === 'qr';
  return {
    kind: qr ? 'qr' : 'official', name: d.profile?.name ?? null, about: d.profile?.about ?? null,
    description: null, address: null, email: null, websites: [], vertical: null, categories: [],
    ...(qr ? { hours: null } : {}), ...d.businessProfile,
    profile_picture_url: null, is_business: true, can_edit: true, edit_blocked_reason: null,
    editable_fields: ['description', 'address', 'email', 'websites', ...(qr ? ['categories', 'hours'] : ['about', 'vertical'])],
  };
}

function checkHours(hours: Record<string, unknown>) {
  try {
    new Intl.DateTimeFormat('es', { timeZone: String(hours.timezone) });
  } catch {
    throw fieldError('hours.timezone', 'Zona horaria inválida.');
  }
  const days = hours.days as { day: string; open: string; close: string }[] | undefined;
  if ((hours.mode === 'specific_hours') !== !!days ||
      (days && (new Set(days.map(d => d.day)).size !== days.length || days.some(d => d.close <= d.open || d.close >= '24:00')))) {
    throw fieldError('hours.days', 'Revisa los días y los horarios de atención.');
  }
  return { ...hours, days: days ?? [] };
}

function maskedProxy(value: string) {
  // Keep the explicit port even for http:80 and https:443, which URL normalizes away.
  const parts = /^(https?|socks5):\/\/(?:([^/?#@\s]+)@)?(\[[\da-f:]+\]|[a-z\d.-]+):(\d+)$/i.exec(value);
  if (!parts || !URL.canParse(value) || !Number(parts[4]) || Number(parts[4]) > 65535) {
    throw fieldError('url', 'Usa un proxy http, https o socks5 con host y puerto, sin ruta.');
  }
  return `${parts[1]}://${parts[2] ? '***:***@' : ''}${parts[3]}:${parts[4]}`;
}

export const deviceSettingsHandlers: HandlerTable = {
  'POST /api/v1/devices/delete': (ctx) => {
    const ids = body(ctx).device_ids as string[];
    if (ids.some(id => !/^dev_[a-zA-Z0-9]{23}$/.test(id))) throw fieldError('device_ids', 'Id de número inválido.');
    const deleted: string[] = [];
    const failed = [];
    for (const id of new Set(ids)) {
      const device = ctx.app.store.devices.get(id);
      if (!device || !sees(ctx.workspace, device.workspaceId)) failed.push({ id, error: 'not_found' });
      else {
        deleteDevice(ctx.app, device);
        deleted.push(id);
      }
    }
    return ok({ deleted, failed });
  },

  'POST /api/v1/devices/{device}/pairing-code': (ctx) => {
    const d = qrDevice(ctx);
    if (d.connected) throw new ApiError(422, 'device_already_connected', 'El número ya está conectado.', { next_step: 'Usa el número conectado.' });
    const phone = String(body(ctx).phone);
    if (phone.startsWith('0')) throw fieldError('phone', 'Incluye el código de país.');
    d.pairing = { phone, expires: Date.now() + 120_000 };
    const code = randomBytes(4).toString('hex').toUpperCase();
    return { ...ok({ code: code.slice(0, 4) + '-' + code.slice(4), device_id: d.id, expires_in_seconds: 120 }), headers: { 'Cache-Control': 'no-store' } };
  },

  'POST /api/v1/devices/{device}/phone-check': (ctx) => {
    const d = qrDevice(ctx);
    if (!d.connected) throw new ApiError(503, 'device_unavailable', 'El número no está conectado.', { next_step: 'Reconéctalo por QR.' });
    const phones = body(ctx).phones as string[];
    const now = Date.now();
    if (!d.checks || d.checks.until <= now) d.checks = { until: now + 60_000, calls: 0, phones: 0 };
    if (d.checks.calls >= 30 || d.checks.phones + phones.length > 2000) {
      throw new ApiError(429, 'rate_limited', 'Este número llegó al límite de consultas.', { next_step: 'Espera y vuelve a intentar.' },
        { 'Retry-After': String(Math.ceil((d.checks.until - now) / 1000)) });
    }
    d.checks.calls++;
    d.checks.phones += phones.length;
    const data = phones.map(phone => {
      const exists = /[13579]$/.test(phone);
      return { input: phone, phone, exists, whatsapp_id: exists ? phone + '@c.us' : null };
    });
    const exists = data.filter(row => row.exists).length;
    return ok({ data, meta: { checked: data.length, exists, not_exists: data.length - exists } });
  },

  'GET /api/v1/devices/{device}/profile': (ctx) =>
    ok({ profile: { name: null, about: null, picture_url: null, ...qrDevice(ctx).profile } }),

  'PUT /api/v1/devices/{device}/profile': (ctx) => {
    const changes = body(ctx);
    const d = deviceOf(ctx, ctx.path.device);
    if (d.kind === 'cloud' && 'name' in changes) throw new ApiError(422, 'display_name_requires_review', 'El nombre visible necesita aprobación.');
    qrDevice(ctx, d);
    if ('picture' in changes) throw fieldError('picture', 'La foto es de solo lectura en el sandbox.');
    d.profile = { ...d.profile, ...changes };
    return ok({ profile: changes });
  },

  'GET /api/v1/devices/{device}/business-profile': (ctx) => ok(businessProfile(deviceOf(ctx, ctx.path.device))),

  'GET /api/v1/devices/{device}/business-profile/categories': (ctx) => {
    qrDevice(ctx);
    const query = String(ctx.query.query ?? '').toLowerCase();
    return ok({ data: categories.filter(c => `${c.name} ${c.label} moda`.toLowerCase().includes(query)) });
  },

  'PATCH /api/v1/devices/{device}/business-profile': (ctx) => {
    const d = deviceOf(ctx, ctx.path.device);
    const changes = body(ctx);
    const keys = Object.keys(changes);
    if (!keys.length) throw fieldError('profile', 'Manda al menos un campo.');
    const editable = businessProfile(d).editable_fields;
    const fields = keys.filter(k => !editable.includes(k));
    if (fields.length) throw new ApiError(422, 'provider_unsupported', 'Estos campos no se pueden editar en este número.', { fields });
    if (Array.isArray(changes.categories) && changes.categories.some(id => !categories.some(c => c.id === id))) {
      throw fieldError('categories', 'Categoría desconocida.');
    }
    if (Array.isArray(changes.websites) && changes.websites.some(url => !URL.canParse(url) || (d.kind === 'qr' && !url.startsWith('https://')))) {
      throw fieldError('websites', 'Revisa las URL de los sitios web.');
    }
    if (isRecord(changes.hours)) changes.hours = checkHours(changes.hours);
    d.businessProfile = { ...d.businessProfile, ...changes };
    return ok({ updated_fields: keys, profile: businessProfile(d) });
  },

  'PUT /api/v1/devices/{device}/privacy': (ctx) => {
    const d = qrDevice(ctx);
    const { except_add, except_remove, ...settings } = body(ctx);
    const targets = Object.keys(settings).filter(k => settings[k] === 'contacts_except');
    if (!targets.length && (except_add || except_remove)) throw fieldError('except_add', 'Indica un ajuste en contacts_except.');
    const add = (except_add ?? []) as string[];
    const remove = (except_remove ?? []) as string[];
    if (add.some(phone => remove.includes(phone))) throw fieldError('except_remove', 'No se puede agregar y quitar el mismo teléfono.');
    d.privacy = { ...d.privacy, ...settings };
    d.exclusions ??= new Map();
    for (const key of targets) {
      const phones = d.exclusions.get(key) ?? new Set<string>();
      for (const phone of add) phones.add(phone);
      for (const phone of remove) phones.delete(phone);
      d.exclusions.set(key, phones);
    }
    return ok({ privacy: body(ctx) });
  },

  'GET /api/v1/devices/{device}/privacy/disallowed-contacts': (ctx) => {
    const setting = String(ctx.query.setting);
    return ok({ setting, phones: [...(qrDevice(ctx).exclusions?.get(setting) ?? [])] });
  },

  'PUT /api/v1/devices/{device}/proxy': (ctx) => {
    const d = qrDevice(ctx);
    const url = maskedProxy(String(body(ctx).url));
    d.proxyEnabled = true;
    return ok({ proxy: { url, enabled: true } });
  },

  'DELETE /api/v1/devices/{device}/proxy': (ctx) => {
    qrDevice(ctx).proxyEnabled = false;
    return ok({ proxy: { url: null, enabled: false } });
  },
};
