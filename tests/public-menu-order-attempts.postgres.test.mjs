import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test, { mock } from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import pg from 'pg';

const database = 'lnd03e_synthetic';
const user = 'lnd03e_owner';
const port = Number(process.env.LND03E_PG_PORT);
const password = process.env.LND03E_PG_PASSWORD;
const restarting = process.env.LND03E_PG_PHASE === 'restart';
const restartKey = 'pm-persistencia-reinicio';
const auth = { idUsuario: 10, idCliente: 1 };
const otherAuth = { idUsuario: 20, idCliente: 2 };
const csrf = 'b'.repeat(64);

const schema = `
  CREATE TABLE estados_pedido (id_estado_pedido integer PRIMARY KEY, descripcion text NOT NULL);
  CREATE TABLE cat_pedidos_estados_pago (id_estado_pago_pedido integer PRIMARY KEY, codigo text);
  CREATE TABLE pedidos (
    id_pedido serial PRIMARY KEY, fecha_hora_pedido timestamp, validacion_pago_vence_at timestamp,
    descripcion_pedido text, descripcion_envio text, sub_total numeric, isv numeric, total numeric,
    id_estado_pedido integer REFERENCES estados_pedido, id_sucursal integer, id_cliente integer,
    id_usuario integer, origen_pedido text, estado_pago text, tipo_entrega text
  );
  CREATE TABLE pedidos_contacto (
    id_pedido integer REFERENCES pedidos, nombre_contacto text, telefono_contacto text,
    telefono_normalizado text, correo text
  );
  CREATE TABLE pedidos_contexto (
    id_pedido integer REFERENCES pedidos, id_canal_pedido integer, id_modalidad_entrega integer
  );
  CREATE TABLE pedidos_pago_control (
    id_pedido_pago_control serial PRIMARY KEY, id_pedido integer REFERENCES pedidos,
    id_estado_pago_pedido integer REFERENCES cat_pedidos_estados_pago,
    monto_total numeric, monto_pagado numeric, monto_pendiente numeric
  );
  CREATE TABLE detalle_pedido (
    id_pedido integer REFERENCES pedidos, id_producto integer, id_receta integer, id_descuento integer,
    sub_total_pedido numeric, total_pedido numeric, estado boolean, cantidad integer,
    observacion text, configuracion_menu jsonb
  );
  CREATE TABLE usuarios (id_usuario integer PRIMARY KEY, tipo_usuario text);
  CREATE TABLE roles (id_rol integer PRIMARY KEY, nombre text);
  CREATE TABLE roles_usuarios (id_rol integer, id_usuario integer);
  CREATE TABLE sesiones_activas (id_sesion text, id_usuario integer, activa boolean, ultima_actividad timestamp);
  INSERT INTO estados_pedido VALUES (1, 'PENDIENTE');
  INSERT INTO cat_pedidos_estados_pago VALUES (1, 'PENDIENTE_PAGO'), (2, ' pagado_confirmado ');
  INSERT INTO usuarios VALUES (10, 'CLIENTE'), (20, 'CLIENTE');
  INSERT INTO sesiones_activas VALUES
    ('sintetica-10', 10, true, timezone('America/Tegucigalpa', now())),
    ('sintetica-20', 20, true, timezone('America/Tegucigalpa', now()));
`;

// Ejecutar con --experimental-test-module-mocks contra un clúster local creado para esta prueba.
test('Cierre de intentos contra PostgreSQL local aislado', { skip: !port || !password, timeout: 60_000 }, async (t) => {
  const pgPool = new pg.Pool({ host: '127.0.0.1', port, database, user, password, ssl: false, statement_timeout: 8000 });
  t.after(() => pgPool.end());
  const { rows: [identity] } = await pgPool.query(
    'SELECT current_database() AS db, current_user AS role, host(inet_server_addr()) AS host'
  );
  assert.deepEqual(identity, { db: database, role: user, host: '127.0.0.1' });

  const migration = await readFile(new URL('../sql/2026-12-03_public_menu_intentos_cerrados.sql', import.meta.url), 'utf8');
  if (!restarting) {
    await pgPool.query(schema);
    await pgPool.query(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role BYPASSRLS;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
    `);
    await pgPool.query(migration);
  }

  // Se controlan las pausas y fallos mediante un cliente instrumentado. Las transacciones y
  // los INSERT de negocio se ejecutan en conexiones reales. Catálogo, inventario y correo son simulados.
  const interception = new AsyncLocalStorage();
  const query = pgPool.query.bind(pgPool);
  const connect = async () => {
    const client = await pgPool.connect();
    try {
      await client.query("SET default_transaction_isolation TO 'repeatable read'");
    } catch (error) {
      client.release(error);
      throw error;
    }
    const hooks = interception.getStore();
    return {
      async query(sql, params) {
        await hooks?.before?.(sql);
        const result = await client.query(sql, params);
        await hooks?.after?.(sql);
        return result;
      },
      release: () => client.release()
    };
  };
  mock.module('../config/db-connection.js', { defaultExport: { query, connect } });
  mock.module('../utils/emailService.js', { namedExports: { enviarCorreo: async () => {} } });
  mock.module('../routers/public_menu/publicMenuInventory.js', {
    namedExports: { validatePublicOrderInventory: async () => {} }
  });
  mock.module('../routers/ventas/services/salsasInventoryService.js', {
    namedExports: {
      attachSalsaInventorySnapshotsToPublicLines: async () => {},
      resolveSalsasInventory: async () => []
    }
  });
  const actualQueries = await import('../routers/public_menu/publicMenuQueries.js');
  const closedBranches = new Set();
  mock.module('../routers/public_menu/publicMenuQueries.js', {
    namedExports: {
      ...actualQueries,
      fetchPublicBranchAvailabilityByIdQuery: async (idSucursal) => ({
        id_sucursal: idSucursal, estado: true, horario_operativo_configurado: true,
        abierto_por_horario: !closedBranches.has(idSucursal)
      }),
      fetchActiveMenuByBranchQuery: async () => ({ id_menu: 1, nombre_sucursal: 'Sucursal sintética' }),
      fetchCatalogRowsByMenuQuery: async () => [{
        id_detalle_menu: 7, tipo_item: 'PRODUCTO', id_item_base: 1, id_producto: 1,
        nombre_item: 'Papas', precio_base: 25, visible: true, estado_item_base: true, cantidad_actual: 10, stock_minimo: 0
      }],
      resolvePublicOrderCatalogContextQuery: async () => ({
        id_canal_pedido: 1, id_modalidad_entrega: 1, id_estado_pago_pedido: 1
      })
    }
  });
  const { closePublicOrderAttemptService, createPublicOrderService, recoverPublicOrderService } =
    await import('../routers/public_menu/publicMenuService.js');

  const close = (key, idSucursal = 1, account = auth) =>
    closePublicOrderAttemptService({ idSucursal, idempotencyKey: key, auth: account });
  const create = (key, idSucursal = 1, account = auth) => createPublicOrderService({
    idSucursal, idempotencyKey: key, auth: account, tipoPedido: 'pickup',
    confirmedTotal: 50,
    items: [{ id_detalle_menu: 7, cantidad: 2 }],
    business: {
      contacto: { nombre: 'Cliente sintético', telefono: '12345678', correo: 'cliente@prueba.invalid' },
      pago: { metodo: 'caja' }
    }
  });
  const closed = (key, idSucursal = 1, account = auth) => ({
    id_cliente: account.idCliente, id_sucursal: idSucursal, idempotency_key: key, estado_intento: 'CERRADO'
  });
  const closedError = { status: 409, message: /intento de pedido.*cerrado/i };
  const closingRows = async (key) => (await query(
    'SELECT id_cliente FROM public_menu_intentos_cerrados WHERE idempotency_key = $1 ORDER BY id_cliente', [key]
  )).rows.map(({ id_cliente: id }) => id);
  const commercialCounts = async () => (await query(`
    SELECT (SELECT COUNT(*) FROM pedidos) AS pedidos, (SELECT COUNT(*) FROM detalle_pedido) AS detalles,
      (SELECT COUNT(*) FROM pedidos_contacto) AS contactos, (SELECT COUNT(*) FROM pedidos_contexto) AS contexto,
      (SELECT COUNT(*) FROM pedidos_pago_control) AS pagos
  `)).rows[0];

  if (restarting) {
    await t.test('reinicio físico conserva el cierre y bloquea una solicitud tardía en otra sucursal', async () => {
      const before = await commercialCounts();
      assert.deepEqual(await closingRows(restartKey), [auth.idCliente]);
      assert.deepEqual(await close(restartKey, 2), closed(restartKey, 2));
      await assert.rejects(create(restartKey, 2), closedError);
      assert.deepEqual(await commercialCounts(), before);
    });
    return;
  }

  const captureOutcome = (result) => result.then((value) => ({ value }), (error) => ({ error }));
  const pauseAfter = (pattern, work) => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const outcome = captureOutcome(interception.run({
      async after(sql) {
        if (pattern.test(sql)) {
          entered.resolve();
          await resume.promise;
        }
      }
    }, work));
    return {
      entered: () => Promise.race([entered.promise, outcome.then(({ value, error }) => {
        throw error ?? new Error('La transacción terminó antes de la pausa: ' + JSON.stringify(value));
      })]),
      release: resume.resolve,
      outcome
    };
  };

  const waitForAdvisoryLock = async () => {
    for (let elapsed = 0; elapsed < 3000; elapsed += 20) {
      const { rowCount } = await query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
      if (rowCount > 0) return;
      await delay(20);
    }
    assert.fail('Debía existir otra conexión esperando el bloqueo transaccional de la llave.');
  };

  await t.test('migración única por cliente y llave, con RLS y sin permisos para roles públicos', async () => {
    const { rows } = await query(`
      SELECT relrowsecurity,
        has_table_privilege('anon', oid, 'INSERT') AS anon_insert,
        has_table_privilege('authenticated', oid, 'SELECT') AS authenticated_select
      FROM pg_class WHERE oid = 'public.public_menu_intentos_cerrados'::regclass
    `);
    assert.deepEqual(rows, [{ relrowsecurity: true, anon_insert: false, authenticated_select: false }]);
    assert.deepEqual(await close(restartKey), closed(restartKey));
    await assert.rejects(query(
      'INSERT INTO public_menu_intentos_cerrados (id_cliente, idempotency_key) VALUES ($1, $2)',
      [auth.idCliente, restartKey]
    ), { code: '23505' });
  });

  await t.test('service_role pierde los permisos sobre los cierres y conserva los de otras tablas', async () => {
    const closedTable = 'public.public_menu_intentos_cerrados';
    const privileges = ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'];
    const granted = async (table) => (await query(`
      SELECT permission
      FROM unnest($2::text[]) AS p(permission)
      WHERE has_table_privilege('service_role', $1::text, permission)
      ORDER BY permission
    `, [table, privileges])).rows.map(({ permission }) => permission);

    assert.deepEqual(await granted(closedTable), []);
    await query('GRANT ALL ON TABLE public.public_menu_intentos_cerrados TO service_role;');
    assert.deepEqual(await granted(closedTable), privileges);
    await query(migration);
    assert.deepEqual(await granted(closedTable), []);

    await query('CREATE TABLE public.lnd04d_acl_control (id integer);');
    assert.deepEqual(await granted('public.lnd04d_acl_control'), privileges);
  });

  await t.test('cierre gana el bloqueo mientras creación espera, sin escrituras comerciales', async () => {
    const key = 'pm-primero-el-cierre';
    const before = await commercialCounts();
    const writer = pauseAfter(/\bINSERT INTO public\.public_menu_intentos_cerrados\b/, () => close(key));
    let creator;
    try {
      await writer.entered();
      creator = captureOutcome(create(key));
      await waitForAdvisoryLock();
    } finally {
      writer.release();
    }
    assert.deepEqual((await writer.outcome).value, closed(key));
    assert.match((await creator).error.message, closedError.message);
    await assert.rejects(create(key, 2), closedError);
    assert.deepEqual(await close(key, 2), closed(key, 2));
    assert.deepEqual(await closingRows(key), [auth.idCliente]);
    assert.deepEqual(await commercialCounts(), before);
  });

  await t.test('creación gana el bloqueo, cierra devolviendo el único pedido y respeta el pago canónico', async () => {
    const key = 'pm-primero-la-creacion';
    const writer = pauseAfter(/\bINSERT INTO pedidos\s*\(/, () => create(key));
    let contender;
    try {
      await writer.entered();
      contender = captureOutcome(close(key));
      await waitForAdvisoryLock();
    } finally {
      writer.release();
    }
    const { value: created } = await writer.outcome;
    const order = {
      id_pedido: created.id_pedido, numero_ticket: created.numero_ticket, total: 50,
      estado: 'PENDIENTE', estado_pago: 'PENDIENTE_PAGO'
    };
    assert.deepEqual((await contender).value, { ...closed(key), estado_intento: 'REGISTRADO', pedido: order });
    assert.deepEqual(await closingRows(key), []);
    const counts = await commercialCounts();

    const replay = await create(key);
    assert.equal(replay.id_pedido, created.id_pedido);
    assert.equal(replay.idempotency.replayed, true);
    await query(
      'INSERT INTO pedidos_pago_control (id_pedido, id_estado_pago_pedido) VALUES ($1, 2)', [created.id_pedido]
    );
    closedBranches.add(1);
    try {
      order.estado_pago = 'PAGADO_CONFIRMADO';
      assert.deepEqual((await close(key)).pedido, order);
      assert.deepEqual(await recoverPublicOrderService({ idSucursal: 1, idempotencyKey: key, auth }), order);
      await assert.rejects(close(key, 2), { status: 409 });
    } finally {
      closedBranches.delete(1);
    }
    const after = await commercialCounts();
    assert.deepEqual(after, { ...counts, pagos: String(Number(counts.pagos) + 1) });
  });

  await t.test('cierre intercalado entre ambas transacciones de creación impide la inserción tardía', async () => {
    const key = 'pm-cierre-entre-transacciones';
    const before = await commercialCounts();
    const creator = pauseAfter(/^COMMIT$/, () => create(key));
    try {
      await creator.entered();
      assert.deepEqual(await close(key), closed(key));
    } finally {
      creator.release();
    }
    const { error } = await creator.outcome;
    assert.equal(error?.status, 409);
    assert.match(error.message, closedError.message);
    assert.deepEqual(await commercialCounts(), before);
  });

  await t.test('rollback de cierre permite crear y rollback de creación permite cerrar sin residuos', async () => {
    const failedClose = 'pm-rollback-de-cierre';
    const forceRollback = (pattern) => ({
      before(sql) { if (pattern.test(sql)) throw new Error('fallo sintético'); }
    });
    await assert.rejects(interception.run(forceRollback(/^COMMIT$/), () => close(failedClose)), /fallo sintético/);
    assert.deepEqual(await closingRows(failedClose), []);
    assert.ok((await create(failedClose)).id_pedido);

    const failedCreate = 'pm-rollback-de-creacion';
    const before = await commercialCounts();
    await assert.rejects(
      interception.run(forceRollback(/\bINSERT INTO detalle_pedido\b/), () => create(failedCreate)), /fallo sintético/
    );
    assert.deepEqual(await close(failedCreate), closed(failedCreate));
    assert.deepEqual(await commercialCounts(), before);
  });

  await t.test('cierre repetido es estable y los clientes con la misma llave quedan aislados', async () => {
    const key = 'pm-cuentas-independientes';
    const existing = await create(key);
    const before = await commercialCounts();
    const receipts = await Promise.all([close(key, 1, otherAuth), close(key, 1, otherAuth)]);
    assert.deepEqual(receipts, [closed(key, 1, otherAuth), closed(key, 1, otherAuth)]);
    assert.deepEqual(await closingRows(key), [otherAuth.idCliente]);
    assert.equal((await close(key)).pedido.id_pedido, existing.id_pedido);
    await assert.rejects(create(key, 2, otherAuth), closedError);
    assert.deepEqual(await commercialCounts(), before);
  });

  await t.test('duplicados entre sucursales y marcadores históricos ambiguos conservan el bloqueo', async () => {
    const duplicate = 'pm-orden-duplicada';
    const partial = 'pm-legacy-parcial';
    const legacyDuplicate = 'pm-duplicado-con-legacy';
    await query(`
      INSERT INTO pedidos (id_cliente, id_sucursal, origen_pedido, descripcion_pedido)
      VALUES (1, 1, 'MENU', $1), (1, 2, 'MENU', $1), (1, 2, NULL, $2),
        (1, 1, 'MENU', $3), (1, 2, NULL, $3)
    `, [duplicate, partial + '-mas', legacyDuplicate].map((key) => '[web] pedido web | idem:' + key));
    const before = await commercialCounts();
    for (const key of [duplicate, partial, legacyDuplicate]) {
      await assert.rejects(close(key), { status: 409 });
      assert.deepEqual(await closingRows(key), []);
    }
    assert.deepEqual(await commercialCounts(), before);
  });

  await t.test('ruta HTTP exige sesión activa y CSRF, y aplica cuota independiente de recuperación y creación', async () => {
    const previousSecret = process.env.JWT_SECRET;
    const secret = 'fake-lnd03e-synthetic-http-jwt';
    process.env.JWT_SECRET = secret;
    const { default: router } = await import('../routers/public_menu/index.js');
    const app = express();
    app.use(express.json(), cookieParser(), router);
    const server = app.listen(0, '127.0.0.1');
    t.after(async () => {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    });
    await once(server, 'listening');
    const key = 'pm-cierre-en-http';
    const post = async (path, { account = auth, token = csrf, session = 'sintetica-10', attemptKey = key, useEnvelope = true } = {}) => {
      const cookie = account ? 'access_token=' + jwt.sign({
        tipo_usuario: 'CLIENTE', id_cliente: account.idCliente, id_usuario: account.idUsuario, sid: session
      }, secret) + '; csrf_token=' + csrf : '';
      const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-csrf-token': token },
        body: JSON.stringify(useEnvelope ? { id_cliente: 2, id_sucursal: 1, idempotency_key: attemptKey } : {})
      });
      return { status: response.status, cacheControl: response.headers.get('cache-control'), body: await response.json() };
    };
    const path = '/pedidos/cerrar-intento';
    const before = await commercialCounts();
    assert.equal((await post(path, { account: null })).status, 401);
    assert.equal((await post(path, { session: 'sin-sesion-activa' })).status, 401);
    assert.equal((await post(path, { token: 'c'.repeat(64) })).status, 403);
    assert.deepEqual(await closingRows(key), []);
    assert.equal((await post(path, { attemptKey: 'invalida' })).status, 400);
    for (let count = 0; count < 4; count += 1) {
      const response = await post(path);
      assert.equal(response.status, 200);
      assert.equal(response.cacheControl, 'no-store');
      assert.deepEqual(response.body.data, closed(key));
    }
    const limited = await post(path);
    assert.equal(limited.status, 429);
    assert.equal(limited.cacheControl, 'no-store');
    assert.equal((await post('/pedidos/recuperar')).status, 404);
    assert.equal((await post('/pedidos', { useEnvelope: false })).status, 400);
    assert.deepEqual(await closingRows(key), [auth.idCliente]);
    assert.deepEqual(await commercialCounts(), before);
  });
});
