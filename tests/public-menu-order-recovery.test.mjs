import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import pool from '../config/db-connection.js';
import publicMenuRouter from '../routers/public_menu/index.js';

const RECOVERY_PATH = '/api/public-menu/pedidos/recuperar';
const CREATE_PATH = '/api/public-menu/pedidos';
const JWT_SECRET = 'fake-jwt-secret-public-menu-recovery-test';
const CSRF_TOKEN = 'a'.repeat(64);
const HEADER_END = '] pedido web | ';
const account = (id) => ({ id_usuario: 100 + id, id_cliente: id, sid: `simulated-${id}`, tipo_usuario: 'CLIENTE' });
const owner = account(1);
const foreignCustomer = account(2);
const exactCustomer = account(3);
const concurrentCustomer = account(4);
const limitedCustomer = account(5);
const nonCustomer = { ...account(6), tipo_usuario: 'ADMIN' };
const paymentCustomer = account(7);

const makeOrder = (id, key, overrides = {}) => ({
  id_pedido: id,
  id_cliente: owner.id_cliente,
  id_sucursal: 1,
  origen_pedido: 'MENU',
  descripcion_pedido: `[public-menu] pedido web | idem:${key} | tel:00000000`,
  total: '235.50',
  estado: 'ENTREGADO',
  estado_pago: 'PAGADO_CONFIRMADO',
  contacto: { nombre: 'contacto simulado' },
  ...overrides
});

const assertReadQuery = (sql) => {
  assert.match(sql, /^\s*SELECT\b/i);
  assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CALL|FOR\s+SHARE|pg_advisory_\w+)\b/i);
};

const getCandidateMarkers = (description) => {
  if (!description.startsWith('[')) return [];
  const markers = [];
  let offset = description.indexOf(HEADER_END);
  while (offset !== -1 && offset <= 61) {
    if (offset >= 2) {
      markers.push(description.slice(offset + HEADER_END.length).split(' | ')[0]);
    }
    offset = description.indexOf(HEADER_END, offset + HEADER_END.length);
  }
  return markers;
};

test('POST /api/public-menu/pedidos/recuperar con Express, autenticación real y PostgreSQL simulado', async (t) => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = JWT_SECRET;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  const existingKey = 'pm-orden-existente:v1';
  const closedKey = 'pm-sucursal-cerrada';
  const deliveryKey = 'pm-delivery_con-pago';
  const duplicateKey = 'pm-same-key-twice';
  const inventedKey = 'pm-marker-inventado';
  const injectedHeaderKey = 'pm-llave-inyectada';
  const realHeaderKey = 'pm-llave-verdadera';
  const concurrentKey = 'pm-creacion-en-curso';
  const pendingControlKey = 'pm-canonico-pendiente';
  const paidControlKey = 'pm-canonico-confirmado';
  const emptyControlKey = 'pm-canonico-sin-codigo';
  const orders = [
    makeOrder(101, existingKey),
    makeOrder(102, closedKey, { id_sucursal: 2, estado: 'CANCELADO', estado_pago: 'CANCELADO_TIMEOUT' }),
    makeOrder(103, deliveryKey, {
      tipo_entrega: 'DELIVERY',
      estado: 'PENDIENTE',
      estado_pago: 'PENDIENTE_VALIDACION',
      descripcion_pedido: `[public-menu] pedido web | idem:${deliveryKey} | tel:00000000 | comp:simulado | dir:domicilio simulado | idem:${inventedKey}`
    }),
    makeOrder(104, existingKey, { id_cliente: exactCustomer.id_cliente }),
    makeOrder(105, existingKey, { id_sucursal: 3 }),
    makeOrder(106, existingKey, { origen_pedido: null }),
    makeOrder(107, 'pm-origin-no-menu', { origen_pedido: 'POS' }),
    makeOrder(108, 'pm-wildcardXtest', { id_cliente: exactCustomer.id_cliente }),
    makeOrder(109, duplicateKey, { id_cliente: exactCustomer.id_cliente }),
    makeOrder(110, duplicateKey, { id_cliente: exactCustomer.id_cliente }),
    makeOrder(111, realHeaderKey, {
      id_cliente: exactCustomer.id_cliente,
      descripcion_pedido: `[x] pedido web | idem:${injectedHeaderKey} | x] pedido web | idem:${realHeaderKey} | tel:00000000`
    }),
    makeOrder(112, pendingControlKey, { id_cliente: paymentCustomer.id_cliente }),
    makeOrder(113, paidControlKey, {
      id_cliente: paymentCustomer.id_cliente,
      estado_pago: 'CANCELADO_TIMEOUT'
    }),
    makeOrder(114, emptyControlKey, {
      id_cliente: paymentCustomer.id_cliente,
      estado_pago: 'PENDIENTE_VALIDACION'
    })
  ];
  const paymentCatalog = new Map([[1, ' pendiente_pago '], [2, 'PAGADO_CONFIRMADO'], [3, ' ']]);
  const paymentControls = [
    { id_pedido: 112, controlId: 3, statusId: 1 },
    { id_pedido: 112, controlId: 1, statusId: 2 },
    { id_pedido: 113, controlId: 2, statusId: 2 },
    { id_pedido: 114, controlId: 4, statusId: 2 },
    { id_pedido: 114, controlId: 5, statusId: 3 }
  ];
  const sessions = new Map(
    [owner, foreignCustomer, exactCustomer, concurrentCustomer, limitedCustomer, nonCustomer, paymentCustomer]
      .map((customer) => [customer.sid, customer.id_usuario])
  );
  const recoveryReads = [];
  let allowCreateSessionTouch = false;
  let createSessionTouches = 0;
  const simulatedQuery = t.mock.method(pool, 'query', async (sql, params) => {
    if (allowCreateSessionTouch && /^\s*UPDATE sesiones_activas\s+SET ultima_actividad\b/.test(sql)) {
      assert.deepEqual(params, [limitedCustomer.sid]);
      createSessionTouches += 1;
      return { rowCount: 1 };
    }
    assertReadQuery(sql);

    if (/\bFROM sesiones_activas sa\b/.test(sql)) {
      const [sid, idUsuario] = params;
      const valid = sessions.get(sid) === idUsuario;
      return { rows: valid ? [{ activa: true, expirada_por_inactividad: false }] : [] };
    }

    assert.match(sql, /SELECT p\.id_pedido, p\.total, ep\.descripcion AS estado,\s+CASE WHEN pago\.codigo IS NULL THEN p\.estado_pago::text ELSE pago\.codigo END AS estado_pago,\s+marker\.ambiguous/);
    assert.match(sql, /LEFT JOIN estados_pedido ep ON ep\.id_estado_pedido = p\.id_estado_pedido/);
    assert.match(sql, /LEFT JOIN LATERAL\s*\(\s*SELECT NULLIF\(UPPER\(TRIM\(cep\.codigo\)\), ''\) AS codigo/);
    assert.match(sql, /FROM public\.pedidos_pago_control ppc\s+INNER JOIN public\.cat_pedidos_estados_pago cep\s+ON cep\.id_estado_pago_pedido = ppc\.id_estado_pago_pedido/);
    assert.match(sql, /WHERE ppc\.id_pedido = p\.id_pedido\s+ORDER BY ppc\.id_pedido_pago_control DESC\s+LIMIT 1\s*\) pago ON true/);
    assert.match(sql, /WHERE p\.id_cliente = \$1\s+AND p\.id_sucursal = \$2\s+AND p\.origen_pedido = 'MENU'/);
    assert.match(sql, /SPLIT_PART\([\s\S]*?' \| ', 1\s*\) = \$3/);
    assert.match(sql, /LIMIT 2;/);
    assert.doesNotMatch(sql, /\b(?:LIKE|ILIKE|COALESCE)\b/);
    recoveryReads.push(params);

    const [idCliente, idSucursal, marker] = params;
    const matches = [];
    for (const order of orders) {
      if (order.id_cliente !== idCliente || order.id_sucursal !== idSucursal || order.origen_pedido !== 'MENU') continue;
      const candidates = getCandidateMarkers(order.descripcion_pedido);
      if (!candidates.includes(marker)) continue;
      const control = paymentControls
        .filter((entry) => entry.id_pedido === order.id_pedido && paymentCatalog.has(entry.statusId))
        .sort((left, right) => right.controlId - left.controlId)[0];
      const paymentCode = paymentCatalog.get(control?.statusId)?.trim().toUpperCase();
      matches.push({ ...order, estado_pago: paymentCode || order.estado_pago, ambiguous: candidates.length > 1 });
    }
    return { rows: matches.slice(0, 2) };
  });
  const connect = t.mock.method(pool, 'connect', async () => assert.fail('unexpected database connection'));

  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/public-menu', publicMenuRouter);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const post = async (body, { customer = owner, csrf = CSRF_TOKEN, path = RECOVERY_PATH } = {}) => {
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
    if (customer) {
      const token = jwt.sign(customer, JWT_SECRET, { expiresIn: '5m' });
      headers.Cookie = `access_token=${token}; csrf_token=${CSRF_TOKEN}`;
    }
    const response = await fetch(baseUrl + path, { method: 'POST', headers, body: JSON.stringify(body) });
    if (path === RECOVERY_PATH) assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: await response.json() };
  };
  const recover = (key, { branch = 1, ...options } = {}) =>
    post({ id_sucursal: branch, idempotency_key: key }, options);

  await t.test('pedido existente con estados y total guardados, sin datos sensibles', async () => {
    const result = await recover(existingKey.toUpperCase());
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data, {
      id_pedido: 101,
      numero_ticket: 'VTA-00101',
      total: 235.5,
      estado: 'ENTREGADO',
      estado_pago: 'PAGADO_CONFIRMADO'
    });
    assert.deepEqual(recoveryReads.at(-1), [owner.id_cliente, 1, `idem:${existingKey}`]);
  });

  await t.test('sucursal cerrada y pedido cancelado por timeout', async () => {
    const result = await recover(closedKey, { branch: '2' });
    assert.equal(result.status, 200);
    assert.equal(result.body.data.id_pedido, 102);
    assert.equal(result.body.data.estado, 'CANCELADO');
    assert.equal(result.body.data.estado_pago, 'CANCELADO_TIMEOUT');
  });

  await t.test('delivery recuperado sin solicitar contacto, dirección, stock ni comprobante', async () => {
    const result = await recover(deliveryKey);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data, {
      id_pedido: 103,
      numero_ticket: 'VTA-00103',
      total: 235.5,
      estado: 'PENDIENTE',
      estado_pago: 'PENDIENTE_VALIDACION'
    });
  });

  await t.test('da precedencia al último código de pago canónico y usa legacy si falta el código', async () => {
    const options = { customer: paymentCustomer };
    const cases = [
      [pendingControlKey, 112, 'PENDIENTE_PAGO'],
      [paidControlKey, 113, 'PAGADO_CONFIRMADO'],
      [emptyControlKey, 114, 'PENDIENTE_VALIDACION']
    ];
    for (const [key, idPedido, estadoPago] of cases) {
      const result = await recover(key, options);
      assert.equal(result.status, 200);
      assert.equal(result.body.data.id_pedido, idPedido);
      assert.equal(result.body.data.estado_pago, estadoPago);
    }
  });

  await t.test('aísla el cliente autenticado, la sucursal y el origen MENU', async () => {
    const result = await post(
      { id_sucursal: 1, idempotency_key: existingKey, id_cliente: owner.id_cliente },
      { customer: foreignCustomer }
    );
    assert.equal(result.status, 404);
    assert.deepEqual(recoveryReads.at(-1), [foreignCustomer.id_cliente, 1, `idem:${existingKey}`]);
    assert.equal((await recover(existingKey, { branch: 4 })).status, 404);
    assert.equal((await recover('pm-origin-no-menu')).status, 404);
    assert.equal((await recover(existingKey, { customer: exactCustomer })).body.data.id_pedido, 104);
  });

  await t.test('rechaza prefijos, comodines y marcadores inyectados en texto libre', async () => {
    assert.equal((await recover(existingKey.slice(0, -1))).status, 404);
    assert.equal((await recover('pm-wildcard_test', { customer: exactCustomer })).status, 404);
    assert.equal((await recover(inventedKey)).status, 404);
  });

  await t.test('valida llave y sucursal antes de buscar el pedido', async () => {
    const queriesBefore = recoveryReads.length;
    const results = await Promise.all([
      ...['short', 'pm-contiene%wildcard', 'aa'.repeat(61), ` ${existingKey}`, [existingKey]]
        .map((key) => recover(key, { customer: foreignCustomer })),
      recover(existingKey, { branch: true, customer: foreignCustomer }),
      recover(existingKey, { branch: 2147483648, customer: foreignCustomer })
    ]);
    assert.deepEqual(results.map(({ status }) => status), Array(7).fill(400));
    assert.equal(recoveryReads.length, queriesBefore);
  });

  await t.test('exige sesión activa de cliente y CSRF antes de leer pedidos', async () => {
    const queriesBefore = recoveryReads.length;
    assert.equal((await recover(existingKey, { customer: null })).status, 401);
    assert.equal((await recover(existingKey, { customer: { ...owner, sid: 'closed-session' } })).status, 401);
    assert.equal((await recover(existingKey, { customer: nonCustomer })).status, 403);
    assert.equal((await recover(existingKey, { csrf: 'b'.repeat(64) })).status, 403);
    assert.equal(recoveryReads.length, queriesBefore);
  });

  await t.test('devuelve conflicto para pedidos duplicados y para una descripción ambigua', async () => {
    const options = { customer: exactCustomer };
    for (const key of [duplicateKey, injectedHeaderKey, realHeaderKey]) {
      const result = await recover(key, options);
      assert.equal(result.status, 409);
      assert.equal(result.body.data, undefined);
    }
  });

  await t.test('consultas concurrentes observan el resultado confirmado y conservan el 404 incierto', async () => {
    const lookup = () => recover(concurrentKey, { customer: concurrentCustomer });
    const pending = makeOrder(115, concurrentKey, { id_cliente: concurrentCustomer.id_cliente });
    const beforeCommit = await Promise.all([lookup(), lookup()]);
    for (const result of beforeCommit) {
      assert.equal(result.status, 404);
      assert.equal(result.body.code, 'PUBLIC_MENU_ORDER_RECOVERY_UNCONFIRMED');
      assert.equal(result.body.data, undefined);
    }

    orders.push(pending);
    const afterCommit = await Promise.all([lookup(), lookup()]);
    for (const result of afterCommit) {
      assert.equal(result.status, 200);
      assert.equal(result.body.data.id_pedido, pending.id_pedido);
    }
  });

  await t.test('las consultas hacen solo SELECT y la cuota por cliente es independiente de la creación', async () => {
    const options = { customer: limitedCustomer };
    const results = await Promise.all(Array.from({ length: 9 }, () => recover(existingKey, options)));
    assert.equal(results.filter(({ status }) => status === 404).length, 8);
    assert.equal(results.filter(({ status }) => status === 429).length, 1);
    assert.equal(connect.mock.callCount(), 0);
    for (const { arguments: [sql] } of simulatedQuery.mock.calls) assertReadQuery(sql);

    allowCreateSessionTouch = true;
    const invalidCreation = await post({}, { ...options, path: CREATE_PATH });
    assert.equal(invalidCreation.status, 400);
    assert.equal(invalidCreation.body.code, 'PUBLIC_MENU_VALIDATION_ERROR');
    assert.equal(createSessionTouches, 1);
  });
});
