import { expect, it } from 'vitest';
import { verify } from './vendor/funnelchat-node/src/webhooks/signature.js';
import { NO_DEVICE, OFFICIAL, QR, startReceiver, startSandbox, subscribe } from './helpers.js';

const base = '/api/v1/devices';
const qr = `${base}/${QR}`;
const official = `${base}/${OFFICIAL}`;
const phone = '12025550101';
const other = '12025550102';

it('lists all twelve operations with state and no invented reads', async () => {
  const api = await startSandbox();
  const { data } = (await api.call('GET', '/_sandbox/operations')).body;
  for (const route of ['POST delete', 'POST pairing-code', 'POST phone-check', 'GET profile', 'PUT profile',
    'GET business-profile', 'PATCH business-profile', 'GET business-profile/categories', 'PUT privacy',
    'GET privacy/disallowed-contacts', 'PUT proxy', 'DELETE proxy']) {
    const [method, suffix] = route.split(' ');
    const path = suffix === 'delete' ? `${base}/delete` : `${base}/{device}/${suffix}`;
    expect(data).toContainEqual(expect.objectContaining({ method, path, simulated: 'stateful' }));
  }
  expect((await api.call('GET', qr + '/privacy')).status).toBe(405);
  expect((await api.call('GET', qr + '/info')).status).toBe(404);
});

it('checks 1–500 phones in order and pairs only a disconnected QR', async () => {
  const api = await startSandbox();
  const check = (phones: string[]) => api.call('POST', qr + '/phone-check', { phones });
  expect((await check([])).status).toBe(422);
  expect((await check([phone])).body.data).toHaveLength(1);
  expect((await check([phone, other, phone])).body).toMatchObject({
    data: [{ whatsapp_id: phone + '@c.us' }, { whatsapp_id: null }, { input: phone }],
    meta: { checked: 3, exists: 2, not_exists: 1 },
  });
  expect((await check(Array(500).fill(phone))).body.data).toHaveLength(500);
  expect((await check(Array(501).fill(phone))).body.error).toBe('too_many_phones');
  expect((await api.call('POST', qr + '/pairing-code', { phone })).body.error).toBe('device_already_connected');
  const id = (await api.call('POST', base, { connection: 'qr' })).body.data.id;
  const path = base + '/' + id;
  expect((await api.call('POST', path + '/phone-check', { phones: [phone] })).body.error).toBe('device_unavailable');
  expect((await api.call('POST', path + '/pairing-code', { phone })).body).toMatchObject({ device_id: id, expires_in_seconds: 120, code: expect.stringMatching(/^\w{4}-\w{4}$/) });
  expect((await api.call('GET', path)).body.connected).toBe(0);
  await api.call('POST', '/_sandbox/devices/' + id + '/connect');
  expect((await api.call('GET', path)).body.number).toBe(phone);
});

it('isolates profile and exceptions by number and setting and resets them', async () => {
  const api = await startSandbox();
  const id = (await api.call('POST', base, { connection: 'qr' })).body.data.id;
  const second = base + '/' + id;
  await api.call('POST', '/_sandbox/devices/' + id + '/connect');
  const read = async (path: string) => (await api.call('GET', path + '/profile')).body.profile;
  const initial = await read(qr);
  await api.call('PUT', qr + '/profile', { name: 'Local' });
  await api.call('PUT', qr + '/profile', { about: 'Prueba' });
  expect((await api.call('PUT', qr + '/profile', { name: 'Otro', picture: 'https://example.test/a.jpg' })).status).toBe(422);
  expect(await read(qr)).toMatchObject({ name: 'Local', about: 'Prueba', picture_url: initial.picture_url });
  expect((await read(second)).name).not.toBe('Local');
  const excluded = async (path: string, setting = 'about') => (await api.call('GET', path + '/privacy/disallowed-contacts?setting=' + setting)).body.phones;
  expect((await api.call('PUT', qr + '/privacy', { except_add: [phone] })).status).toBe(422);
  await api.call('PUT', qr + '/privacy', { about: 'contacts_except', last_seen: 'contacts_except', except_add: [phone, other] });
  await api.call('PUT', qr + '/privacy', { about: 'contacts_except', except_remove: [phone] });
  expect(await excluded(qr)).toEqual([other]);
  expect(await excluded(qr, 'last_seen')).toEqual([phone, other]);
  expect(await excluded(second)).toEqual([]);
  await api.call('POST', '/_sandbox/reset');
  expect(await excluded(qr)).toEqual([]);
  expect(await read(qr)).toEqual(initial);
});

it('applies business fields according to the number type', async () => {
  const api = await startSandbox();
  const path = qr + '/business-profile';
  const categories = (await api.call('GET', path + '/categories?query=ropa')).body.data;
  const changes = { categories: [categories[0].id], description: 'Prueba' };
  expect((await api.call('PATCH', path, changes)).body.profile).toMatchObject(changes);
  expect((await api.call('GET', path)).body).toMatchObject(changes);
  expect((await api.call('PATCH', path, { description: null, websites: [] })).body.profile).toMatchObject({ description: null, websites: [] });
  expect((await api.call('PATCH', path, { vertical: 'AUTO' })).body.error).toBe('provider_unsupported');
  const meta = official + '/business-profile';
  expect((await api.call('PATCH', meta, changes)).body.error).toBe('provider_unsupported');
  await api.call('PATCH', meta, { vertical: 'AUTO' });
  expect((await api.call('GET', meta)).body).toMatchObject({ vertical: 'AUTO', categories: [] });
});

it('rejects QR-only actions on official numbers and keeps proxy credentials out of history', async () => {
  const api = await startSandbox();
  const proxy = { url: 'http://fake:dummy@proxy.example.test:8080' };
  for (const [method, suffix, body] of [
    ['GET', 'profile'], ['PUT', 'profile', { about: 'Demo' }], ['POST', 'phone-check', { phones: [phone] }],
    ['POST', 'pairing-code', { phone }], ['PUT', 'privacy', { read_receipts: false }],
    ['GET', 'privacy/disallowed-contacts?setting=about'], ['GET', 'business-profile/categories'],
    ['PUT', 'proxy', proxy], ['DELETE', 'proxy'],
  ] as const) {
    expect((await api.call(method, official + '/' + suffix, body)).body.error, suffix).toBe('provider_unsupported');
  }
  expect((await api.call('PUT', qr + '/proxy', proxy)).body.proxy).toEqual({ url: 'http://***:***@proxy.example.test:8080', enabled: true });
  expect((await api.call('PUT', qr + '/proxy', { url: proxy.url + '/path' })).status).toBe(422);
  const state = async () => (await api.call('GET', '/_sandbox/state')).body.devices.find((d: { id: string }) => d.id === QR);
  expect((await state()).proxy_enabled).toBe(true);
  for (const path of [qr, '/_sandbox/state', '/_sandbox/requests']) expect(JSON.stringify((await api.call('GET', path)).body)).not.toContain('dummy');
  expect((await api.call('DELETE', qr + '/proxy')).body.proxy).toEqual({ url: null, enabled: false });
  expect((await state()).proxy_enabled).toBe(false);
});

it('validates the entire batch before deleting and reports missing ids', async () => {
  const api = await startSandbox();
  const del = (body: unknown) => api.call('POST', base + '/delete', body);
  expect((await del({ device_ids: QR })).status).toBe(422);
  expect((await del({ device_ids: Array(51).fill(QR) })).body.error).toBe('too_many_ids');
  expect((await del({ all: true, device_ids: [QR] })).status).toBe(422);
  expect((await del({ device_ids: [QR, 'bad'] })).status).toBe(422);
  expect((await del({ device_ids: [QR, NO_DEVICE] })).body).toEqual({ deleted: [QR], failed: [{ id: NO_DEVICE, error: 'not_found' }] });
  expect((await api.call('GET', qr)).status).toBe(404);
  expect((await api.call('GET', official)).status).toBe(200);
});

it('delivers signed device envelopes to a local receiver', async () => {
  const api = await startSandbox();
  const receiver = await startReceiver();
  const types = ['device.connected', 'device.deleted', 'device.disconnected', 'device.proxy_failed'];
  const { secret } = await subscribe(api, receiver.url, types);
  for (const type of types) await api.call('POST', '/_sandbox/events/' + type);
  const deliveries = await receiver.waitFor(types.length);
  for (const type of types) {
    const delivery = deliveries.find(d => d.json.type === type)!;
    expect(verify(delivery.raw, String(delivery.headers['x-funnelchat-signature']), secret)).toBe(true);
    expect(delivery.json).toMatchObject({ id: expect.any(String), version: 1, occurred_at: expect.any(String), type,
      data: { device: { id: expect.stringMatching(/^dev_/) }, workspace_id: expect.any(Number) } });
    if (type === 'device.proxy_failed') expect(delivery.json.data).toMatchObject({ reason: 'proxy_unreachable', failed_at: expect.any(String) });
  }
});

it('limits phone checks by device and clears the counter on reset', async () => {
  const api = await startSandbox();
  const check = () => api.call('POST', qr + '/phone-check', { phones: Array(500).fill(phone) });
  for (let i = 0; i < 4; i++) expect((await check()).status).toBe(200);
  const limited = await check();
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
  await api.call('POST', '/_sandbox/reset');
  expect((await check()).status).toBe(200);
});

it('allows 30 calls per minute independently on each QR', async () => {
  const api = await startSandbox();
  const id = (await api.call('POST', base, { connection: 'qr' })).body.data.id;
  await api.call('POST', '/_sandbox/devices/' + id + '/connect');
  const check = (path: string) => api.call('POST', path + '/phone-check', { phones: [phone] });
  for (let i = 0; i < 30; i++) expect((await check(qr)).status).toBe(200);
  expect((await check(qr)).status).toBe(429);
  expect((await check(base + '/' + id)).status).toBe(200);
});
