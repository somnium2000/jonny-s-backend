import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createVentasRecoveryHandler } from '../routers/ventas/handlers/ventasRecoveryHandler.js';

const operation = 'POST /ventas';
const success = { operation, id_pedido: 41, id_factura: 51, status: 'SUCCESS' };

async function check(row, { allowed = true, key = 'test-key', event = 'FETCH_ERROR',
  action = operation, connectError = false } = {}) {
  const result = { logs: [], queries: [], released: false, http: 200 };
  const client = {
    query: async (sql, args) => {
      result.queries.push({ sql, args });
      return { rows: row ? [row] : [] };
    },
    release: () => { result.released = true; }
  };
  const handler = createVentasRecoveryHandler({
    pool: { connect: async () => {
      if (connectError) throw new Error('unavailable');
      return client;
    } },
    resolveRequestUserSucursalScope: async () => ({ idUsuario: 7 }),
    resolveCajaSession: async () => ({ ok: allowed }),
    normalizePedidoText: value => value || null,
    logger: { warn: (...args) => result.logs.push(args), error: () => {} }
  });
  await handler({
    headers: { 'idempotency-key': key },
    query: { operation: action, id_sucursal: '1', id_sesion_caja: '12', client_event: event }
  }, {
    set(name, value) { result[name] = value; },
    status(http) { result.http = http; return this; },
    json(body) { result.body = body; }
  });
  return result;
}

test('la ruta de recuperación es anterior a :id y exige permiso de creación', async () => {
  const source = await readFile(new URL('../routers/ventas.js', import.meta.url), 'utf8');
  const recovery = source.indexOf("router.get('/ventas/idempotency-result', checkPermission(['VENTAS_CREAR'])");
  assert.ok(recovery >= 0 && recovery < source.indexOf("router.get('/ventas/:id',"));
  assert.match(source, /status = 'FAILED'[^;]+WHERE idempotency_key = \$1 AND status = 'IN_PROGRESS' AND request_hash = \$4/);
});

test('consulta de solo lectura, limitada al usuario, sucursal y sesión, con diagnóstico mínimo', async () => {
  const result = await check({ ...success, response_body: { requiere_cocina: true, contacto: 'privado' } });
  assert.equal(result['Cache-Control'], 'private, no-store');
  assert.equal(result.queries.length, 1);
  assert.match(result.queries[0].sql, /^\s*SELECT/);
  assert.deepEqual(result.queries[0].args, ['test-key', 7, 1, 12]);
  assert.equal(result.released, true);
  assert.equal(result.body.response_body.id_factura, 51);
  assert.equal(result.body.response_body.requiere_cocina, true);
  assert.equal(result.body.response_body.monto_pendiente, null);
  assert.equal(result.body.response_body.contacto, undefined);
  assert.deepEqual(result.logs[0][1], { event: 'FETCH_ERROR', outcome: 'SUCCESS', operation, sucursal: 1, sesion: 12 });
  assert.equal((await check(success, { event: 'texto libre' })).logs.length, 0);
});

test('sesión ajena, solicitud sin clave o caída de la base no confirman una factura', async () => {
  for (const [options, http] of [[{ allowed: false }, 404], [{ key: '' }, 400], [{ connectError: true }, 500]]) {
    const result = await check(success, options);
    assert.equal(result.http, http);
    assert.equal(result.queries.length, 0);
    assert.equal(result.body.id_factura, undefined);
  }
});

for (const [label, row, http, status] of [
  ['ausencia', null, 404, 'NOT_FOUND'],
  ['procesando', { operation, status: 'IN_PROGRESS' }, 200, 'PROCESSING'],
  ['rechazo', { operation, status: 'FAILED' }, 200, 'FAILED'],
  ['estado desconocido', { ...success, status: 'OTHER' }, 409, 'UNKNOWN'],
  ['otra operación', { ...success, operation: 'OTHER' }, 409, 'CONFLICT'],
  ['sin factura', { ...success, id_factura: null }, 409, 'CONFLICT'],
  ['factura distinta', { ...success, response_body: { id_factura: 52 } }, 409, 'CONFLICT'],
  ['otra caja', { ...success, response_body: { id_sesion_caja: 89 } }, 409, 'CONFLICT']
]) {
  test(label, async () => {
    const result = await check(row);
    assert.equal(result.http, http);
    assert.equal(result.body.status, status);
    assert.equal(result.body.id_factura, undefined);
    assert.equal(result.logs[0][1].outcome, status);
  });
}

test('crear pedido pendiente admite pedido sin factura y cobrar conserva el saldo parcial', async () => {
  const pending = 'POST /ventas/pedidos-pendientes';
  const payment = 'POST /ventas/pedidos/:id/registrar-pago';
  const order = await check({ ...success, operation: pending, id_factura: null }, { action: pending });
  assert.equal(order.body.id_pedido, 41);
  const charge = await check({ ...success, operation: payment,
    response_body: { id_cuenta_division: 8, monto_pendiente: '150.00' } }, { action: payment });
  assert.equal(charge.body.response_body.monto_pendiente, 150);
  assert.equal(charge.body.response_body.id_cuenta_division, 8);
});
