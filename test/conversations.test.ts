import { expect, it } from 'vitest';
import { startSandbox, startReceiver, subscribe, QR, CONTACT, OFFICIAL } from './helpers.js';
import { verify } from './vendor/funnelchat-node/src/webhooks/signature.js';
const contact = '/api/v1/contacts/' + CONTACT;
const qr = '/api/v1/devices/' + QR;
const official = '/api/v1/devices/' + OFFICIAL;
const broadcasts = '/api/v1/broadcasts';

it('registra carruseles válidos, rechaza tarjetas incompatibles y muestra el origen', async () => {
  const { call } = await startSandbox();
  const card = {
    file: 'https://example.org/a.jpg',
    file_type: 'image',
    text: 'A',
    buttons: [{ type: 'url', label: 'Abrir', url: 'https://example.org' }],
  };
  const send = (cards: unknown[]) => call('POST', contact + '/message/carousel', { device_id: QR, text: 'Prueba', cards });
  expect((await send([card])).status).toBe(422);
  expect((await send([card, { ...card, file_type: 'video' }])).body.error).toBe('carousel_cards_inconsistent');
  const res = await send([card, card]);
  expect(res.body).toMatchObject({ warnings: [], message: { type: 'interactive', origin_name: 'api' } });
  expect((await call('GET', contact + '/messages')).body.data).toContainEqual(
    expect.objectContaining({ id: res.body.message.id, origin_name: 'api' }),
  );
  expect((await call('POST', contact + '/message/otp', { device_id: OFFICIAL, code: '123456', text: 'Tu código' })).body.error).toBe(
    'template_required',
  );
});

it('edita, fija y borra sin duplicar el envío', async () => {
  const { call } = await startSandbox();
  const send = () => call('POST', contact + '/message', { text: 'Texto', device_id: QR }, { 'Idempotency-Key': 'uno' });
  const id = (await send()).body.message.id;
  expect((await send()).body.message.id).toBe(id);
  const url = contact + '/messages/' + id;
  await expect.poll(async () => (await call('GET', url)).body.status).toBe('read');
  expect((await call('PUT', url, { text: 'Nuevo' })).status).toBe(202);
  expect((await call('PUT', url + '/pin', { device_id: QR, duration_days: 7 })).status).toBe(202);
  expect((await call('GET', url)).body).toMatchObject({ pinned: true, edited_at: expect.any(String) });
  expect((await call('GET', contact + '/messages')).body.data[0].text).toBe('Nuevo');
  expect((await call('DELETE', url + '?scope=everyone')).status).toBe(202);
  expect((await call('GET', contact + '/messages')).body.data[0].deleted_scope).toBe('everyone');
});

it('simula, crea una vez, pausa y reanuda la difusión', async () => {
  const { call } = await startSandbox();
  const data = { name: 'Aviso', device_id: QR, message: { type: 0, text: 'Prueba' }, send_mode: 'now' };
  expect((await call('POST', broadcasts, { ...data, dry_run: true })).body.contacts_count).toBeGreaterThan(0);
  const list = async () => (await call('GET', broadcasts)).body.data;
  expect(await list()).toHaveLength(0);
  const create = () => call('POST', broadcasts, data, { 'Idempotency-Key': 'prueba' });
  const created = await create();
  expect(created.status).toBe(201);
  expect((await create()).headers.get('idempotent-replayed')).toBe('true');
  expect(await list()).toHaveLength(1);
  const url = broadcasts + '/' + created.body.id;
  expect((await call('POST', url + '/pause')).status).toBe(200);
  expect((await call('GET', url)).body.status).toBe(9);
  expect((await call('POST', url + '/pause')).status).toBe(409);
  expect((await call('POST', url + '/resume')).status).toBe(200);
  expect((await list())[0].status).toBe(1);
});

it('aísla bloqueos, listas y catálogo y reinicia el estado', async () => {
  const { call } = await startSandbox();
  expect((await call('POST', contact + '/report', { device_id: QR, block: true })).body.contact.blocked).toBe(true);
  expect((await call('GET', qr + '/blocked-contacts')).body.data).toHaveLength(1);
  expect((await call('GET', official + '/blocked-contacts')).body.data).toHaveLength(0);
  expect((await call('POST', contact + '/message', { device_id: QR, text: 'Hola' })).body.error).toBe('recipient_blocked');
  const list = { name: 'Prueba', phones: ['5491155550101'] };
  expect((await call('POST', official + '/transmission-lists', list)).body.error).toBe('provider_unsupported');
  expect((await call('POST', qr + '/transmission-lists', list)).status).toBe(201);
  expect((await call('GET', qr + '/transmission-lists')).body.data[0]).toMatchObject(list);
  const products = qr + '/catalog/products',
    collections = qr + '/catalog/collections';
  const res = await call('POST', products, {
    name: 'Bolso',
    description: 'Piel',
    price: 1500,
    currency: 'COP',
    images: ['https://example.org/a.jpg'],
  });
  expect(res.status).toBe(201);
  const id = res.body.product.id;
  const collection = (await call('POST', collections, { name: 'Ofertas', product_ids: [id] })).body.collection;
  const members = collections + '/' + collection.id + '/products';
  expect((await call('GET', members)).body.data[0].id).toBe(id);
  expect((await call('DELETE', products + '/' + id)).status).toBe(204);
  expect((await call('GET', members)).body.data).toHaveLength(0);
  await call('POST', '/_sandbox/reset');
  for (const path of [collections, qr + '/transmission-lists', qr + '/blocked-contacts']) expect((await call('GET', path)).body.data).toHaveLength(0);
});

it('publica operaciones con estado y entrega eventos firmados a un receptor local', async () => {
  const api = await startSandbox();
  const ops = (await api.call('GET', '/_sandbox/operations')).body.data;
  for (const suffix of ['/message/carousel', '/whatsapp-status', '/transmission-lists', '/catalog/products', '/broadcasts'])
    expect(ops).toContainEqual(
      expect.objectContaining({ path: expect.stringMatching(new RegExp(suffix + '$')), method: 'POST', simulated: 'stateful' }),
    );
  const types = [
    'message.sent_from_phone',
    'message.deleted',
    'message.delete_failed',
    'message.edited',
    'message.edit_failed',
    'message.pinned',
    'message.unpinned',
    'chat.deleted',
    'chat.delete_failed',
    'contact.blocked',
    'contact.unblocked',
    'broadcast.paused',
  ];
  const receiver = await startReceiver();
  const { secret } = await subscribe(api, receiver.url, types);
  for (const type of types) expect((await api.call('POST', '/_sandbox/events/' + type, {})).status).toBe(202);
  const deliveries = await receiver.waitFor(types.length);
  expect(deliveries.map((d) => d.json.type).sort()).toEqual(types.sort());
  for (const d of deliveries) {
    expect(verify(d.raw, String(d.headers['x-funnelchat-signature']), secret)).toBe(true);
    expect(d.json).toMatchObject({
      type: d.headers['x-funnelchat-event'],
      id: expect.stringMatching(/^evt_/),
      version: 1,
      occurred_at: expect.any(String),
      data: { workspace_id: expect.any(Number) },
    });
    if (d.json.type === 'message.sent_from_phone') expect(d.json.data.message.origin_name).toBe('business_app');
  }
});

it('crea una plantilla OTP, sincroniza y conserva la plantilla del número oficial', async () => {
  const { call } = await startSandbox();
  const res = await call('POST', official + '/templates', {
    name: 'codigo_acceso',
    category: 'AUTHENTICATION',
    language_code: 'es',
    buttons: [{ type: 'COPY_CODE', text: 'Copiar código' }],
  });
  expect(res.body).toMatchObject({ name: 'codigo_acceso', status: 'PENDING' });
  expect((await call('POST', official + '/templates', {})).status).toBe(202);
  expect((await call('GET', '/api/v1/templates/' + res.body.id)).body.category).toBe('AUTHENTICATION');
});

it('guarda foto, ubicación, video, botones y pedido, y borrar el chat conserva el historial', async () => {
  const { call } = await startSandbox();
  const image = (await call('POST', contact + '/refresh-image', { device_id: QR })).body.contact.image;
  expect((await call('GET', contact)).body.image).toBe(image);
  const file = 'https://example.org/a.mp4';
  for (const [type, payload] of Object.entries({
    location: { latitude: 1, longitude: 2 },
    'video-note': { file },
    'cta-buttons': { text: 'Abrir', buttons: [{ type: 'url', label: 'Ver', url: 'https://example.org' }] },
    order: { currency: 'COP', items: [{ name: 'Bolso', quantity: 1, price: 1200 }] },
  })) {
    const res = await call('POST', contact + '/message/' + type, { device_id: QR, ...payload });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await call('GET', contact + '/messages/' + res.body.message.id)).body.device_id).toBe(QR);
  }
  const status = await call('POST', qr + '/whatsapp-status', { type: 'text', text: 'Hola' });
  expect(status.body.status.type).toBe('text');
  expect(
    (await call('POST', qr + '/whatsapp-status/' + status.body.status.id + '/reply', { type: 'text', phone: '5491155550101', text: 'Adiós' })).body
      .reply.status_id,
  ).toBe(status.body.status.id);
  const before = (await call('GET', contact + '/messages')).body.data.length;
  expect((await call('DELETE', contact + '/chat?device_id=' + QR)).status).toBe(202);
  expect((await call('GET', contact + '/messages')).body.data).toHaveLength(before);
});

it('acepta borradores mínimos y rechaza campos de otra clase de mensaje antes de cotizar', async () => {
  const { call } = await startSandbox();
  const created = await call('POST', broadcasts, { name: 'Borrador', is_draft: true });
  expect(created.status).toBe(201);
  const path = broadcasts + '/' + created.body.id;
  expect((await call('GET', path)).body).toMatchObject({ status: 8, device_id: null, value: null });
  expect((await call('POST', path + '/start')).status).toBe(422);
  const mixed = await call('POST', broadcasts, {
    name: 'Prueba',
    device_id: QR,
    dry_run: true,
    message: { type: 0, text: 'Hola', template_id: 'tpl_A9Acuxz2VtEFqJsjXIgGtMj' },
  });
  expect(mixed.body).toMatchObject({ error: 'validation_failed', errors: { 'message.template_id': expect.any(Array) } });
});

it('rechaza pagos fuera de Brasil y mantiene el pedido con pago y el PIX en el historial brasileño', async () => {
  const { call } = await startSandbox();
  const data = { currency: 'BRL', items: [{ name: 'Bolso', quantity: 1, price: 12 }], payment: { card: true } };
  const order = contact + '/message/order';
  expect((await call('POST', order, { ...data, device_id: QR })).body.error).toBe('payment_not_available');
  const device = (await call('POST', '/api/v1/devices', { connection: 'qr', alias: 'Brasil' })).body.data.id;
  await call('POST', '/_sandbox/devices/' + device + '/connect', { number: '551155550101' });
  const sent = await call('POST', order, { ...data, device_id: device });
  expect(sent.status).toBe(200);
  const row = (await call('GET', contact + '/messages')).body.data[0];
  expect(row).toMatchObject({ id: sent.body.message.id, type: 10, type_name: 'interactive' });
  expect(JSON.parse(row.content)).toEqual({ message: null, order: { currency: data.currency, items: data.items }, payment: data.payment });
  const pix = { key_type: 'EMAIL', pix_key: 'tienda@example.org', merchant_name: 'Ejemplo' };
  expect((await call('POST', contact + '/message/pix', { ...pix, device_id: device })).status).toBe(200);
  expect((await call('POST', contact + '/message/pix', { ...pix, device_id: QR })).body.error).toBe('pix_not_available');
  await call('POST', qr + '/transmission-lists', { name: 'Prueba', phones: ['5491155550101'] });
  expect((await call('GET', '/api/v1/devices/' + device + '/transmission-lists')).body.data).toEqual([]);
});

it('permite botones con imagen en la ventana oficial y rechaza QR, listas y tipos incompatibles', async () => {
  const { call } = await startSandbox();
  const data = { text: 'Menú', file: 'https://example.org/menu.png', options: [{ id: 'a', label: 'Ver' }] };
  const send = (fields: object) => call('POST', contact + '/message', { ...data, device_id: OFFICIAL, ...fields });
  await call('POST', '/_sandbox/inbound/message', { device_id: OFFICIAL, contact_id: CONTACT, text: 'Hola' });
  expect((await send({ device_id: QR })).body.error).toBe('provider_unsupported');
  expect((await send({ file_type: 'video' })).body.errors.file_type).toBeDefined();
  expect((await send({ options: ['a', 'b', 'c', 'd'].map((id) => ({ id, label: id })) })).body.error).toBe('media_not_allowed_with_list');
  const result = await send({});
  expect(result.body).toMatchObject({ message: { type: 'interactive' } });
  expect((await call('GET', contact + '/messages')).body.data[0].file).toBe(data.file);
});

it('confirma un borrador de forma atómica y filtra por nombre y estado antes de paginar', async () => {
  const { call } = await startSandbox();
  const draft = (await call('POST', broadcasts, { name: 'Oferta', is_draft: true })).body;
  const url = broadcasts + '/' + draft.id;
  const update = { as_draft: false, type: 0, value: 'Aviso', send_mode: 'now' };
  const failed = await call('PUT', url, { ...update, device_id: OFFICIAL, name: 'Cambio', shipping_speed: 1 });
  expect(failed.body.error).toBe('provider_unsupported');
  expect((await call('GET', url)).body).toMatchObject({ name: 'Oferta', status: 8, device_id: null });
  expect((await call('PUT', url, { ...update, device_id: QR })).body.status).toBe(1);
  expect((await call('GET', url)).body.status).toBe(1);
  expect((await call('POST', url + '/pause')).status).toBe(200);
  await call('POST', broadcasts, { name: 'Noticias', device_id: QR, message: { type: 0, text: 'Nuevo' }, send_mode: 'now' });
  expect((await call('GET', broadcasts)).body.data).toHaveLength(2);
  expect((await call('GET', broadcasts + '?status[]=9')).body.data.map((r: { name: string }) => r.name)).toEqual(['Oferta']);
  expect((await call('GET', broadcasts + '?name=noti')).body.data.map((r: { name: string }) => r.name)).toEqual(['Noticias']);
});

it('distingue un QR desconectado de un número oficial al consultar listas', async () => {
  const { call } = await startSandbox();
  await call('POST', '/_sandbox/devices/' + QR + '/disconnect');
  expect(await call('GET', qr + '/transmission-lists')).toMatchObject({ status: 422, body: { error: 'device_unavailable' } });
  expect(await call('GET', official + '/transmission-lists')).toMatchObject({ status: 422, body: { error: 'provider_unsupported' } });
});
