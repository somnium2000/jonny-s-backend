import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import express from 'express';
import { registerCuentasAbiertasRoutes } from '../handlers/cuentasAbiertasHandlers.js';
import { formatCuentaMoney, parseCuentaMoneyCents } from '../services/cuentasAbiertasService.js';

const decimal = (cents) => formatCuentaMoney(cents);
const result = (rows = []) => ({ rows, rowCount: rows.length });
const sum = (values) => values.reduce((total, value) => total + (parseCuentaMoneyCents(value) || 0n), 0n);

const createInertDb = () => {
  const state = { accounts: [], orders: [], operations: [], history: [], invoices: [], invoiceExtras: [], cobros: [], nextAccount: 100,
    nextOrder: 900, nextInvoice: 700 };
  let failDetail = false;
  let cashSessionActive = true;
  let notified = 0;
  let reservedLoyalty = 0;
  let salsaSnapshots = 0;
  let readOnlyTransactions = 0;
  const restore = (snapshot) => {
    for (const key of Object.keys(state)) state[key] = snapshot[key];
  };
  const pool = { async connect() {
    let snapshot = null;
    return {
      async query(sql, params = []) {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (q.startsWith('BEGIN')) {
          if (q === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY') readOnlyTransactions++;
          snapshot = structuredClone(state); return result();
        }
        if (q === 'COMMIT') { snapshot = null; return result(); }
        if (q === 'ROLLBACK') { if (snapshot) restore(snapshot); snapshot = null; return result(); }
        if (q.includes('FROM information_schema.tables') && params[0] === 'detalle_factura_extras')
          return result([{ exists: true }]);
        if (q.includes('FROM public.detalle_factura_extras') && q.includes('id_detalle_factura = ANY'))
          return result(state.invoiceExtras.filter((row) => params[0].includes(row.id_detalle_factura))
            .map((row) => ({ ...row, nombre: row.nombre_extra_snapshot })));
        if (q.includes('FROM public.usuarios u') && q.includes('LEFT JOIN public.empleados')) return result([{ id_sucursal: 1 }]);
        if (q.includes('FROM public.v_usuarios_sucursales_scope') || q.includes('FROM public.empleados_sucursales'))
          return result([{ id_sucursal: 1, es_principal: true }]);
        if (q.startsWith('INSERT INTO public.cuentas_abiertas_operaciones')) {
          const [branch, actor, session, operation, key, hash, account] = params;
          if (state.operations.some((op) => op.idempotency_key === key)) return result();
          const row = { id_operacion: state.operations.length + 1, id_sucursal: branch, id_usuario: actor,
            id_sesion_caja_origen: session, operacion: operation, idempotency_key: key, request_hash: hash,
            id_cuenta_abierta: account, status: 'IN_PROGRESS' };
          state.operations.push(row);
          return result([{ id_operacion: row.id_operacion }]);
        }
        if (q.startsWith('SELECT id_operacion, id_sucursal, id_usuario, id_sesion_caja_origen'))
          return result(state.operations.filter((op) => op.idempotency_key === params[0]));
        if (q.startsWith('UPDATE public.cuentas_abiertas_operaciones')) {
          const op = state.operations.find((row) => row.id_operacion === params[0]);
          Object.assign(op, { status: 'SUCCESS', http_status: params[1], response_body: JSON.parse(params[2]),
            id_cuenta_abierta: params[3], id_pedido: params[4], id_factura: params[5] });
          return result([op]);
        }
        if (q.startsWith('SELECT operacion,id_sucursal,id_usuario,id_cuenta_abierta,id_sesion_caja_origen,status'))
          return result(state.operations.filter((op) => op.idempotency_key === params[0]));
        if (q.startsWith('INSERT INTO public.cuentas_abiertas ')) {
          const account = { id_cuenta_abierta: state.nextAccount++, id_sucursal: params[0], id_cliente: params[1],
            referencia: params[2], id_usuario_apertura: params[3], id_sesion_caja_apertura: params[4],
            estado: 'ABIERTA', version: 1, total_cierre: null, fecha_apertura: '2026-12-06 10:00:00', fecha_cierre: null };
          state.accounts.push(account); return result([account]);
        }
        if (q.startsWith('SELECT id_cuenta_abierta, id_sucursal, id_cliente, referencia, estado, version,'))
          return result(state.accounts.filter((a) => a.id_cuenta_abierta === params[0]));
        if (q.startsWith('UPDATE public.pedidos SET id_cuenta_abierta')) {
          state.orders.find((o) => o.id_pedido === params[0]).id_cuenta_abierta = params[1]; return result([{}]);
        }
        if (q.startsWith('UPDATE public.cuentas_abiertas SET version=version+1')) {
          const account = state.accounts.find((a) => a.id_cuenta_abierta === params[0]);
          account.version++; return result([{ ...account }]);
        }
        if (q.startsWith('UPDATE public.cuentas_abiertas SET estado=')) {
          const account = state.accounts.find((a) => a.id_cuenta_abierta === params[0]);
          Object.assign(account, { estado: 'CERRADA', version: account.version + 1, total_cierre: params[1],
            id_usuario_cierre: params[2], id_sesion_caja_cierre: params[3], fecha_cierre: '2026-12-06 11:00:00' });
          return result([{ ...account }]);
        }
        if (q.startsWith('INSERT INTO public.cuentas_abiertas_historial')) {
          state.history.push({ id_cuenta_abierta: params[0], id_sucursal: params[1], tipo_evento: params[2],
            id_pedido: params[3], id_factura: params[4], id_usuario: params[5], version: params[6],
            detalle: JSON.parse(params[7]), fecha_evento: '2026-12-06 10:00:00' });
          return result([{}]);
        }
        if (q.includes('COUNT(*)::int AS pedidos_count') && q.includes('FROM public.pedidos p')) {
          const rows = state.orders.filter((o) => o.id_cuenta_abierta === params[0]);
          return result([{ pedidos_count: rows.length, total: decimal(sum(rows.map((o) => o.total))),
            monto_pagado: decimal(sum(rows.map((o) => o.monto_pagado))),
            monto_pendiente: decimal(sum(rows.map((o) => o.monto_pendiente))) }]);
        }
        if (q.startsWith('SELECT ca.*, COALESCE(SUM(ppc.monto_total)')) {
          assert.match(q, /LPAD\(ps\.id_pedido::text,GREATEST\(5,LENGTH\(ps\.id_pedido::text\)\),'0'\)/);
          return result(state.accounts.filter((a) => a.id_sucursal === params[0])
            .map((a) => ({ ...a, total: decimal(sum(state.orders.filter((o) => o.id_cuenta_abierta === a.id_cuenta_abierta).map((o) => o.total))),
              monto_pendiente: decimal(sum(state.orders.filter((o) => o.id_cuenta_abierta === a.id_cuenta_abierta).map((o) => o.monto_pendiente))),
              pedidos_count: state.orders.filter((o) => o.id_cuenta_abierta === a.id_cuenta_abierta).length,
              numero_pedido_inicial: `PED-${String(state.orders.find((o) => o.id_cuenta_abierta === a.id_cuenta_abierta)?.id_pedido || '').padStart(5, '0')}` }))); }
        if (q.startsWith('SELECT COUNT(*)::int AS total FROM public.cuentas_abiertas')) {
          assert.match(q, /LPAD\(ps\.id_pedido::text,GREATEST\(5,LENGTH\(ps\.id_pedido::text\)\),'0'\)/);
          return result([{ total: state.accounts.length }]);
        }
        if (q.startsWith('SELECT COUNT(*)::int AS cuentas_abiertas')) return result([{
          cuentas_abiertas: state.accounts.filter((a) => a.estado === 'ABIERTA').length,
          saldo_pendiente: decimal(sum(state.orders.filter((o) =>
            state.accounts.some((a) => a.id_cuenta_abierta === o.id_cuenta_abierta && a.estado === 'ABIERTA'))
            .map((o) => o.monto_pendiente)))
        }]);
        if (q.startsWith("SELECT p.id_pedido,'PED-' || LPAD(p.id_pedido::text,GREATEST(5,LENGTH(p.id_pedido::text)),'0') AS numero_pedido") && q.includes('JOIN public.detalle_pedido dp'))
          return result(state.orders.filter((o) => o.id_cuenta_abierta === params[0]).flatMap((o) => o.details.map((d) => ({
            id_pedido: o.id_pedido, numero_pedido: `PED-${String(o.id_pedido).padStart(5, '0')}`,
            fecha_hora_pedido: o.fecha_hora_pedido,
            estado_preparacion: 'EN_PREPARACION', id_detalle_pedido: d.id_detalle_pedido, cantidad: 1,
            nombre_item: d.nombre_item, precio_unitario: d.precio_unitario,
            descuento: '0.00', subtotal: d.total_pedido, total: d.total_pedido }))));
        if (q.startsWith('SELECT (SELECT COALESCE(SUM(p.sub_total)')) {
          const rows = state.orders.filter((o) => o.id_cuenta_abierta === params[0]);
          return result([{ subtotal: decimal(sum(rows.map((o) => o.total))), impuestos: '0.00', descuentos: '0.00' }]);
        }
        if (q.startsWith("SELECT p.id_pedido,'PED-' || LPAD(p.id_pedido::text,GREATEST(5,LENGTH(p.id_pedido::text)),'0') AS numero_pedido") && q.includes('JOIN public.pedidos_pago_control ppc'))
          return result(state.orders.filter((o) => o.id_cuenta_abierta === params[0]).map((o) => ({
            id_pedido: o.id_pedido, numero_pedido: `PED-${String(o.id_pedido).padStart(5, '0')}`,
            fecha_hora_pedido: o.fecha_hora_pedido, total: o.total,
            estado_pago: o.estado_pago, monto_pendiente: o.monto_pendiente,
            estado_pago_control: o.estado_pago, estado_pago_nombre: o.estado_pago === 'PENDIENTE_PAGO' ? 'Pendiente de pago' : 'Pago confirmado' })));
        if (q.startsWith('SELECT tipo_evento,id_pedido,id_factura')) return result(state.history.filter((h) => h.id_cuenta_abierta === params[0]));
        if (q.startsWith('SELECT id_factura,codigo_venta FROM public.facturas')) return result(state.invoices.filter((f) => f.id_cuenta_abierta === params[0]));
        if (q.startsWith('SELECT p.id_pedido,p.total,p.isv,p.estado_pago'))
          return result(state.orders.filter((o) => o.id_cuenta_abierta === params[0]).map((o) => ({ ...o,
            isv: '0.00', id_sucursal: 1, estado_pedido_descripcion: 'COMPLETADO',
            id_pedido_pago_control: o.id_pedido, monto_total: o.total,
            estado_pago_codigo: o.estado_pago, id_factura: o.id_factura || null })));
        if (q.startsWith('SELECT 1 FROM public.ventas_cuenta_divisiones')) return result();
        if (q.startsWith('SELECT 1 FROM public.facturas WHERE id_pedido=')) return result();
        if (q.startsWith('SELECT id_estado_pago_pedido FROM public.cat_pedidos_estados_pago')) return result([{ id_estado_pago_pedido: 2 }]);
        if (q.startsWith('INSERT INTO public.facturas ')) {
          const invoice = { id_factura: state.nextInvoice++, id_cuenta_abierta: params[1], codigo_venta: params[5], detailsTotal: '0.00' };
          state.invoices.push(invoice); return result([{ id_factura: invoice.id_factura }]);
        }
        if (q.startsWith('INSERT INTO public.facturas_cobros')) {
          state.cobros.push({ id_factura: params[0], id_metodo_pago: params[5], monto: params[6], referencia: params[7] });
          return result([{}]);
        }
        if (q.startsWith('SELECT dp.id_pedido,dp.id_detalle_pedido')) {
          assert.match(q, /cuenta_snapshot/);
          assert.doesNotMatch(q, /JOIN public\.productos|JOIN public\.recetas/);
          return result(state.orders.filter((o) => params[0].includes(o.id_pedido)).flatMap((o) => o.details.map((d) => ({ ...d,
            id_pedido: o.id_pedido, id_producto: 1, id_descuento: null, id_receta: null,
            cantidad: 1, observacion: null, configuracion_menu: null,
            nombre_item: d.nombre_item, precio_unitario: d.precio_unitario }))));
        }
        if (q.startsWith('SELECT COALESCE(SUM(total_detalle),0)::text'))
          return result([{ total: state.invoices.find((f) => f.id_factura === params[0]).detailsTotal }]);
        if (q.startsWith("SELECT set_config('jonnys.cuenta_cierre_id'")) return result([{ set_config: params[0] }]);
        if (q.startsWith('UPDATE public.pedidos_pago_control')) {
          const order = state.orders.find((o) => o.id_pedido === params[0]);
          order.monto_pagado = order.total; order.monto_pendiente = '0.00'; order.estado_pago = 'PAGADO_CONFIRMADO';
          order.id_factura = params[4]; return result([{}]);
        }
        throw new Error(`Unhandled inert SQL: ${q.slice(0, 100)}`);
      },
      release() {}
    };
  } };
  const deps = {
    pool,
    hasColumn: async () => true,
    validatePedidoPendienteIdempotencyKeyHeader: (key) => key ? { ok: true, value: key } : { ok: false, status: 400, code: 'KEY_REQUIRED', message: 'Key required' },
    createVentasPerfTracker: () => ({ now: () => 0, add() {} }),
    buildPedidoPendientePayload: async ({ body }) => {
      if (!cashSessionActive) return { ok: false, status: 409, body: { code: 'NO_ACTIVE_SESSION', message: 'Closed cash session' } };
      return { ok: true, data: { total: decimal(sum(body.items.map((item) => item.precio))), id_sucursal: body.id_sucursal,
        pedido_lines: body.items } };
    },
    attachSalsaInventorySnapshotsToLines: async ({ lines, idSucursal }) => {
      assert.equal(idSucursal, 1);
      assert.ok(Array.isArray(lines) && lines.length > 0);
      salsaSnapshots++;
    },
    createPedidoPendienteLegacyInTransaction: async ({ pedidoPendiente, captureHistoricalSnapshot }) => {
      assert.equal(captureHistoricalSnapshot, true);
      const idPedido = state.nextOrder++;
      state.orders.push({ id_pedido: idPedido, total: pedidoPendiente.total,
        monto_pagado: '0.00', monto_pendiente: pedidoPendiente.total, estado_pago: 'PENDIENTE_PAGO',
        fecha_hora_pedido: '2026-12-06 10:00:00', details: [{ id_detalle_pedido: idPedido,
          sub_total_pedido: pedidoPendiente.total, total_pedido: pedidoPendiente.total,
          nombre_item: pedidoPendiente.pedido_lines[0]?.nombre || 'Producto histórico',
          precio_unitario: pedidoPendiente.pedido_lines[0]?.precio,
          extras_detalle: pedidoPendiente.pedido_lines[0]?.extras_detalle || [] }] });
      return { idPedido, responseBody: { total: pedidoPendiente.total, requiere_cocina: true,
        requiere_revision: false, accion_operativa: 'ENVIAR_COCINA', lineas_invalidas: [] } };
    },
    resolveCajaSession: async ({ idSesionCaja }) => !cashSessionActive ? { ok: false, reason: 'NO_ACTIVE_SESSION' }
      : idSesionCaja !== 1 ? { ok: false, reason: 'SESSION_SCOPE_MISMATCH' }
      : { ok: true, data: { id_caja: 1, id_sesion_caja: 1 } },
    lockCajaFinancialSession: async () => {},
    validateCajaSessionOpenForFinancialWrite: async () => ({ id_caja: 1, id_sesion_caja: 1 }),
    resolveMetodoPagoRegistroPedido: async (_client, { idMetodoPago }) => ({
      id_metodo_pago: idMetodoPago, codigo: idMetodoPago === 1 ? 'EFECTIVO' : idMetodoPago === 2 ? 'TARJETA' : 'TRANSFERENCIA',
      afecta_efectivo: idMetodoPago === 1
    }),
    parseBooleanish: Boolean,
    normalizePedidoText: (value) => value || null,
    normalizePedidoTextNoSlice: (value) => value == null ? null : String(value).replace(/\s+/g,' ').trim() || null,
    generarCodigoDocumento: async () => ({ codigo: 'VTA-QA-1', fecha_operacion: '2026-12-06' }),
    obtenerConfigFacturacionParaVenta: async () => ({ snapshot: {}, idConfig: 1 }),
    aplicarSnapshotEnFactura: async () => {},
    fetchDetallePedidoExtras: async (_client, ids) => new Map(state.orders.flatMap((order) =>
      order.details.filter((detail) => ids.includes(detail.id_detalle_pedido))
        .map((detail) => [detail.id_detalle_pedido, detail.extras_detalle]))),
    insertDetalleFacturasDesdePedidoBatch: async ({ idFactura, rows }) => {
      if (failDetail) throw new Error('INERT_MID_CLOSE_FAILURE');
      assert.ok(rows.every((row) => row.nombre_item && row.precio_unitario !== null && row.origen_factura === 'CUENTA_ABIERTA'));
      const invoice = state.invoices.find((f) => f.id_factura === idFactura);
      invoice.lineSnapshots = [...(invoice.lineSnapshots || []), ...rows.map((row) => ({
        nombre_item: row.nombre_item, precio_unitario: row.precio_unitario
      }))];
      invoice.detailsTotal = decimal(sum([invoice.detailsTotal, ...rows.map((row) => row.total_pedido)]));
      return { inserted: rows.map((row) => ({ id_detalle_pedido: row.id_detalle_pedido,
        id_detalle_factura: row.id_detalle_pedido + 1000 })) };
    },
    insertDetalleFacturaExtrasBatch: async ({ detailRows, insertedRows }) => {
      for (let i = 0; i < detailRows.length; i++) {
        for (const extra of detailRows[i].line.extras_detalle || []) {
          state.invoiceExtras.push({ id_detalle_factura: insertedRows[i].id_detalle_factura,
            id_extra: extra.id_extra, nombre_extra_snapshot: extra.nombre,
            cantidad: extra.cantidad, precio_unitario: extra.precio_unitario,
            subtotal: extra.subtotal, estado: true });
        }
      }
      return detailRows.reduce((count, row) => count + (row.line.extras_detalle?.length || 0), 0);
    },
    updatePedidoLegacyPagoConfirmado: async () => {},
    reservePaidInvoiceAccumulation: async () => { reservedLoyalty++; },
    notifyPaidInvoice: async () => { notified++; }
  };
  return { state, deps, setFailDetail: (value) => { failDetail = value; },
    setCashSessionActive: (value) => { cashSessionActive = value; },
    stats: () => ({ notified, reservedLoyalty, salsaSnapshots, readOnlyTransactions }) };
};

test('inert HTTP: abrir, agregar dos consumos, precuenta, rollback, cobrar con cambio y recuperar sin caja abierta', async () => {
  const db = createInertDb();
  const app = express();
  app.use(express.json());
  app.use((req,_res,next) => {
    const actor = Number(req.headers['x-test-user'] || 1);
    const restricted = req.headers['x-test-restricted'] === '1';
    const noPermission = req.headers['x-test-no-permission'] === '1';
    req.user = { id_usuario: actor };
    req.__accessContext = { idUsuario: actor, isSuperAdmin: !restricted && !noPermission,
      permissions: new Set(noPermission ? [] : ['VENTAS_CREAR','VENTAS_VER']), roles: new Set() };
    req.__isSuperAdmin = !restricted && !noPermission;
    next();
  });
  registerCuentasAbiertasRoutes(app, () => db.deps);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, { method = 'GET', body, key, actor, restricted, noPermission } = {}) => {
    const response = await fetch(base + path, { method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}),
        ...(actor ? { 'x-test-user': String(actor) } : {}),
        ...(restricted ? { 'x-test-restricted': '1' } : {}),
        ...(noPermission ? { 'x-test-no-permission': '1' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  const openBody = { id_sucursal: 1, id_sesion_caja: 1, referencia: 'Mesa 4', items: [{ precio: '10.00', nombre: 'Alitas precio histórico',
    extras_detalle: [{ id_extra: 7, nombre: 'Salsa', cantidad: 1, precio_unitario: '2.00', subtotal: '2.00' }] }] };
  const opened = await request('/ventas/cuentas-abiertas', { method: 'POST', body: openBody, key: 'open-1' });
  assert.equal(opened.status, 201);
  assert.equal(opened.body.id_cuenta_abierta, 100);
  assert.equal(opened.body.id_pedido, 900);
  assert.equal(opened.body.requiere_cocina, true);
  assert.equal(opened.body.numero_pedido, 'PED-00900');
  assert.equal(opened.body.total_productos, 1);
  assert.equal(opened.body.total, '10.00');
  assert.equal((await request('/ventas/cuentas-abiertas', { method:'POST',body:openBody,key:'open-1' })).body.idempotent_replay,true);
  assert.equal(db.state.orders.length,1);
  assert.equal((await request('/ventas/cuentas-abiertas', { method:'POST',body:openBody,key:'other-no-permission',noPermission:true })).status,403);
  assert.equal((await request('/ventas/cuentas-abiertas', { method:'POST',body:{...openBody,id_sucursal:2},
    key:'other-branch',restricted:true })).body.code,'CUENTA_SUCURSAL_NO_AUTORIZADA');
  assert.equal((await request('/ventas/cuentas-abiertas', { method:'POST',body:{...openBody,id_sucursal:2},key:'open-1' })).body.code,
    'CUENTA_IDEMPOTENCY_CONFLICT');
  assert.equal((await request('/ventas/cuentas-abiertas', { method:'POST',body:openBody,key:'open-1',actor:2 })).body.code,
    'CUENTA_IDEMPOTENCY_CONFLICT');
  assert.equal(db.state.operations.length, 1);
  const listed = await request('/ventas/cuentas-abiertas?id_sucursal=1');
  assert.equal(listed.body.items[0].id_cuenta_abierta, 100);
  assert.equal(listed.body.items[0].numero_pedido_inicial, 'PED-00900');
  assert.deepEqual(listed.body.summary, { cuentas_abiertas: 1, saldo_pendiente: '10.00' });
  const add = async (version, price, key) => request('/ventas/cuentas-abiertas/100/consumos', {
    method: 'POST', body: { id_sucursal: 1, id_sesion_caja: 1, version, items: [{ precio: price }] }, key
  });
  const firstAddition = await add(1, '20.00', 'add-1');
  assert.equal(firstAddition.body.total, '30.00');
  assert.equal(firstAddition.body.id_pedido, 901);
  assert.equal(firstAddition.body.requiere_cocina, true);
  assert.equal((await add(1, '20.00', 'add-1')).body.idempotent_replay,true);
  assert.equal(db.state.orders.length,2);
  const secondAddition = await add(2, '30.00', 'add-2');
  assert.equal(secondAddition.body.total, '60.00');
  assert.equal(secondAddition.body.id_pedido, 902);
  const byLaterCode = await request('/ventas/cuentas-abiertas?id_sucursal=1&q=PED-00901');
  assert.equal(byLaterCode.body.items[0].numero_pedido_inicial, 'PED-00900');
  assert.equal(byLaterCode.body.summary.saldo_pendiente, '60.00');
  const accountDetail = await request('/ventas/cuentas-abiertas/100');
  assert.equal(accountDetail.body.numero_pedido_inicial, 'PED-00900');
  assert.deepEqual(accountDetail.body.pedidos.map((row) => row.numero_pedido), ['PED-00900','PED-00901','PED-00902']);
  assert.deepEqual(accountDetail.body.pedidos.map((row) => row.estado_pago_control),
    ['PENDIENTE_PAGO', 'PENDIENTE_PAGO', 'PENDIENTE_PAGO']);
  assert.equal(db.stats().salsaSnapshots, 3);
  assert.equal((await add(1, '99.00', 'stale')).body.code, 'CUENTA_VERSION_CONFLICT');
  const precuenta = await request('/ventas/cuentas-abiertas/100/precuenta');
  assert.deepEqual(precuenta.body.pedidos, [900,901,902]);
  assert.equal(precuenta.body.total, '60.00');
  assert.equal(precuenta.body.leyenda, 'Precuenta no fiscal');
  assert.equal(precuenta.body.items[0].nombre_item, 'Alitas precio histórico');
  assert.equal(precuenta.body.items[0].precio_unitario, '10.00');
  assert.equal(precuenta.body.items[0].estado_preparacion, 'EN_PREPARACION');
  assert.equal(precuenta.body.items[0].extras[0].nombre, 'Salsa');
  assert.ok(db.stats().readOnlyTransactions >= 2);
  const closeBody = { id_sucursal: 1, id_sesion_caja: 1, version: 3,
    id_metodo_pago: 1, monto_recibido: '70.00' };
  assert.equal((await request('/ventas/cuentas-abiertas/100/cobrar', { method:'POST',
    body:{...closeBody,id_sesion_caja:2},key:'wrong-session' })).status,403);
  db.setFailDetail(true);
  assert.equal((await request('/ventas/cuentas-abiertas/100/cobrar', { method:'POST',body:closeBody,key:'close-fail' })).status, 500);
  assert.equal(db.state.accounts[0].estado, 'ABIERTA');
  assert.equal(db.state.invoices.length, 0);
  db.setFailDetail(false);
  const closed = await request('/ventas/cuentas-abiertas/100/cobrar', { method:'POST',body:closeBody,key:'close-fail' });
  assert.equal(closed.status, 201);
  assert.equal(closed.body.monto_aplicado, '60.00');
  assert.equal(closed.body.monto_recibido, '70.00');
  assert.equal(closed.body.cambio, '10.00');
  assert.equal(db.state.invoices.length, 1);
  assert.deepEqual(db.state.invoices[0].lineSnapshots[0], {
    nombre_item: 'Alitas precio histórico', precio_unitario: '10.00'
  });
  assert.equal(db.state.invoiceExtras.length, 1);
  const { fetchDetalleFacturaExtras } = await import('../services/ventaDetalleReadService.js');
  const invoiceExtras = await fetchDetalleFacturaExtras(await db.deps.pool.connect(), [1900]);
  assert.equal(invoiceExtras.get(1900)?.[0]?.nombre, 'Salsa');
  const originalSupabaseUrl = process.env.SUPABASE_URL;
  const originalSupabaseKey = process.env.SUPABASE_SERVICE_KEY;
  process.env.SUPABASE_URL = 'http://127.0.0.1:1';
  process.env.SUPABASE_SERVICE_KEY = 'inert-test-key';
  let buildVentaDetailPayloadForScope;
  try {
    ({ buildVentaDetailPayloadForScope } = await import('../handlers/ventasReadHandlers.js'));
  } finally {
    if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupabaseUrl;
    if (originalSupabaseKey === undefined) delete process.env.SUPABASE_SERVICE_KEY;
    else process.env.SUPABASE_SERVICE_KEY = originalSupabaseKey;
  }
  const ticketRunner = { async query(sql, params = []) {
    const q = String(sql).replace(/\s+/g,' ');
    if (q.includes('FROM facturas f')) return result([{ id_factura: closed.body.id_factura,
      id_cuenta_abierta: 100, id_pedido: null, id_sucursal: 1, codigo_venta: 'VTA-QA-1',
      facturacion_snapshot: {}, total: '60.00', sub_total: '60.00', estado_pedido: 'CUENTA_CERRADA' }]);
    if (q.includes('FROM public.pedidos p WHERE p.id_cuenta_abierta'))
      return result(db.state.orders.filter((order) => order.id_cuenta_abierta === 100)
        .map((order) => ({ id_pedido: order.id_pedido, total: order.total })));
    if (q.includes('FROM public.facturas_cobros fc')) return result([]);
    if (q.includes('FROM detalle_facturas df'))
      return result(db.state.orders.filter((order) => order.id_cuenta_abierta === 100)
        .flatMap((order) => order.details.map((detail) => ({ id_detalle: detail.id_detalle_pedido + 1000,
          id_pedido: order.id_pedido, id_detalle_pedido: detail.id_detalle_pedido,
          tipo_item: 'PRODUCTO', id_producto: 1, nombre_item: 'Producto',
          cantidad: 1, precio_unitario: detail.total_pedido, sub_total: detail.total_pedido,
          subtotal_linea: detail.total_pedido, total_linea: detail.total_pedido,
          descuento: 0, descuento_linea: 0, descuento_global: 0 }))));
    if (q.includes('FROM information_schema.tables')) return result([{ exists: true }]);
    if (q.includes('FROM public.detalle_factura_extras'))
      return result(db.state.invoiceExtras.filter((row) => params[0].includes(row.id_detalle_factura))
        .map((row) => ({ ...row, nombre: row.nombre_extra_snapshot })));
    return result([]);
  } };
  const ticket = await buildVentaDetailPayloadForScope({ idFactura: closed.body.id_factura,
    allowedSucursalIds: [1], useHistoricalFacturacionSnapshot: true, queryRunner: ticketRunner,
    loadReversiones: async () => [] });
  assert.equal(ticket.status, 200);
  assert.equal(ticket.body.items[0].extras[0].nombre, 'Salsa');
  assert.equal(db.stats().reservedLoyalty, 1);
  db.setCashSessionActive(false);
  const replay = await request('/ventas/cuentas-abiertas/100/cobrar', { method:'POST',body:closeBody,key:'close-fail' });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.idempotent_replay, true);
  const conflicting = await request('/ventas/cuentas-abiertas/100/cobrar', { method:'POST',
    body:{...closeBody,monto_recibido:'80.00'},key:'close-fail' });
  assert.equal(conflicting.body.code,'CUENTA_IDEMPOTENCY_CONFLICT');
  assert.equal((await request('/ventas/cuentas-abiertas/100/cobrar', { method:'POST',body:closeBody,key:'close-2' })).body.code,'CUENTA_CERRADA');
  const recovery = await request('/ventas/cuentas-abiertas/idempotency-result?operation=COBRAR&id_cuenta_abierta=100&id_sucursal=1&id_sesion_caja=1', { key:'close-fail' });
  assert.equal(recovery.status, 201);
  assert.equal(recovery.body.id_factura, closed.body.id_factura);
  assert.equal(db.state.invoices.length, 1);
  assert.equal((await add(3, '5.00', 'add-closed')).body.code, 'CUENTA_CERRADA');
  const detail = await request('/ventas/cuentas-abiertas/100');
  assert.equal(detail.body.id_factura, closed.body.id_factura);
  assert.equal(detail.body.pedidos.length, 3);
  assert.equal(detail.body.pedidos[0].items[0].nombre_item, 'Alitas precio histórico');
  db.setCashSessionActive(true);
  const cardOpen = await request('/ventas/cuentas-abiertas', {method:'POST',
    body:{...openBody,referencia:'Tarjeta',items:[{precio:'12.00'}]},key:'open-card'});
  assert.equal(cardOpen.status,201);
  assert.equal((await request('/ventas/cuentas-abiertas/101/consumos', {method:'POST',
    body:{id_sucursal:1,id_sesion_caja:1,version:1,items:[{precio:'1.00'}]},key:'add-1'})).body.code,
    'CUENTA_IDEMPOTENCY_CONFLICT');
  const cardCloseBody={id_sucursal:1,id_sesion_caja:1,version:1,id_metodo_pago:2,referencia_pago:'TARJETA-123'};
  assert.equal((await request('/ventas/cuentas-abiertas/101/cobrar', {method:'POST',
    body:{...cardCloseBody,referencia_pago:'X'.repeat(101)},key:'card-long'})).body.code,'CUENTA_REFERENCIA_LARGA');
  const cardClosed=await request('/ventas/cuentas-abiertas/101/cobrar', {method:'POST',body:cardCloseBody,key:'card-close'});
  assert.equal(cardClosed.status,201);
  assert.equal(cardClosed.body.monto_aplicado,'12.00');
  assert.equal(cardClosed.body.monto_recibido,null);
  assert.equal(cardClosed.body.cambio,'0.00');
  assert.equal(db.state.invoices.length,2);
  const transferOpen=await request('/ventas/cuentas-abiertas', {method:'POST',
    body:{...openBody,referencia:'Transferencia',items:[{precio:'8.00'}]},key:'open-transfer'});
  assert.equal(transferOpen.status,201);
  const transferClosed=await request('/ventas/cuentas-abiertas/102/cobrar', {method:'POST',
    body:{id_sucursal:1,id_sesion_caja:1,version:1,id_metodo_pago:3,referencia_pago:'BANCO-456'},key:'transfer-close'});
  assert.equal(transferClosed.status,201);
  assert.equal(transferClosed.body.monto_aplicado,'8.00');
  assert.equal(transferClosed.body.monto_recibido,null);
  const splitOpen=await request('/ventas/cuentas-abiertas', {method:'POST',
    body:{...openBody,referencia:'Dividida',items:[{precio:'20.00'}]},key:'open-split'});
  assert.equal(splitOpen.status,201);
  const splitBody={id_sucursal:1,id_sesion_caja:1,version:1,pagos_divididos:[
    {etiqueta:'Persona 1',id_metodo_pago:1,monto:'8.00',monto_recibido:'10.00'},
    {etiqueta:'Persona 2',id_metodo_pago:2,monto:'12.00',referencia_pago:'TARJETA-SPLIT'}]};
  const splitUrl='/ventas/cuentas-abiertas/103/cobrar';
  assert.equal((await request(splitUrl,{method:'POST',body:{...splitBody,pagos_divididos:[
    splitBody.pagos_divididos[0],{...splitBody.pagos_divididos[1],monto:'11.99'}]},key:'split-unbalanced'})).body.code,
    'CUENTA_PAGOS_NO_CUADRAN');
  assert.equal(db.state.invoices.length,3);
  const splitClosed=await request(splitUrl,{method:'POST',body:splitBody,key:'split-close'});
  assert.equal(splitClosed.status,201);
  assert.equal(splitClosed.body.metodo_pago,'MIXTO');
  assert.equal(splitClosed.body.monto_aplicado,'20.00');
  assert.equal(splitClosed.body.monto_recibido,'10.00');
  assert.equal(splitClosed.body.cambio,'2.00');
  assert.deepEqual(db.state.cobros.filter((row)=>row.id_factura===splitClosed.body.id_factura)
    .map((row)=>[row.id_metodo_pago,row.monto]),[[1,'8.00'],[2,'12.00']]);
  assert.equal((await request(splitUrl,{method:'POST',body:splitBody,key:'split-close'})).body.idempotent_replay,true);
  assert.equal(db.state.cobros.filter((row)=>row.id_factura===splitClosed.body.id_factura).length,2);
});

test('operation hash includes account URL, branch, actor, original session and payload', async () => {
  const { buildCuentaOperationHash } = await import('../services/cuentasAbiertasService.js');
  const base = { operacion:'COBRAR',idCuentaAbierta:100,idSucursal:1,idUsuario:1,
    idSesionCaja:1,body:{version:3,monto_recibido:'70.00'} };
  const hash = buildCuentaOperationHash(base);
  assert.equal(hash, buildCuentaOperationHash({ ...base, body:{monto_recibido:'70.00',version:3} }));
  for (const variant of [
    {operacion:'AGREGAR'},{idCuentaAbierta:101},{idSucursal:2},{idUsuario:2},
    {idSesionCaja:2},{body:{...base.body,monto_recibido:'80.00'}}
  ]) assert.notEqual(hash,buildCuentaOperationHash({...base,...variant}));
});
