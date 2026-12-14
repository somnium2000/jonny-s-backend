import { checkPermission, requestHasAnyPermission } from '../../../middleware/checkPermission.js';
import { resolveRequestUserSucursalScope } from '../../../utils/sucursalScope.js';
import { mapCajaFinancialLockError } from '../../../services/cajaFinancialLockService.js';
import {
  buildCuentaOperationHash, completeCuentaOperation, formatCuentaMoney,
  parseCuentaMoneyCents, readCuentaTotals, reserveCuentaOperation
} from '../services/cuentasAbiertasService.js';

class CuentaApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const reject = (status, code, message) => { throw new CuentaApiError(status, code, message); };
const parseId = (value) => {
  if (!/^[1-9]\d*$/.test(String(value ?? ''))) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};
const money = (value) => {
  const cents = parseCuentaMoneyCents(value);
  if (cents === null) reject(409, 'CUENTA_TOTAL_INVALIDO', 'El saldo de la cuenta no es valido.');
  return cents;
};
const branchAllowed = (scope, idSucursal) => Boolean(scope?.isSuperAdmin)
  || (Array.isArray(scope?.allowedSucursalIds) && scope.allowedSucursalIds.map(Number).includes(idSucursal))
  || Number(scope?.userSucursalId) === idSucursal;

const accountRow = async (client, idCuenta, { lock = false } = {}) => {
  const result = await client.query(
    `SELECT id_cuenta_abierta, id_sucursal, id_cliente, referencia, estado, version,
            total_cierre, id_usuario_apertura, id_usuario_cierre,
            id_sesion_caja_apertura, id_sesion_caja_cierre, fecha_apertura, fecha_cierre,
            (SELECT CONCAT_WS(' ',per.nombre,per.apellido) FROM public.clientes c
               JOIN public.personas per ON per.id_persona=c.id_persona
              WHERE c.id_cliente=cuentas_abiertas.id_cliente) AS nombre_cliente
       FROM public.cuentas_abiertas WHERE id_cuenta_abierta = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [idCuenta]
  );
  return result.rows[0] || null;
};

const accountDto = (row, totals = null) => ({
  id_cuenta_abierta: Number(row.id_cuenta_abierta),
  id_sucursal: Number(row.id_sucursal),
  id_cliente: row.id_cliente === null ? null : Number(row.id_cliente),
  nombre_cliente: row.nombre_cliente || null,
  referencia: row.referencia || null,
  estado: row.estado,
  version: Number(row.version),
  fecha_apertura: row.fecha_apertura,
  fecha_cierre: row.fecha_cierre,
  id_factura: row.id_factura ? Number(row.id_factura) : null,
  total: row.estado === 'CERRADA' ? row.total_cierre : (totals?.total ?? '0.00'),
  monto_pendiente: row.estado === 'CERRADA' ? '0.00' : (totals?.monto_pendiente ?? '0.00'),
  pedidos_count: totals ? Number(totals.pedidos_count) : undefined,
  numero_pedido_inicial: row.numero_pedido_inicial || null
});

const loadContext = async (client, req, idSucursal) => {
  const scope = await resolveRequestUserSucursalScope(req, client);
  const idUsuario = parseId(scope?.idUsuario);
  if (!idUsuario) reject(401, 'CUENTA_USUARIO_REQUERIDO', 'No se pudo resolver el usuario autenticado.');
  if (!branchAllowed(scope, idSucursal)) reject(403, 'CUENTA_SUCURSAL_NO_AUTORIZADA', 'No puedes operar cuentas de otra sucursal.');
  return { scope, idUsuario };
};

const withClient = async (res, pool, action, { transaction = false, readOnly = false } = {}) => {
  let client;
  let begun = false;
  try {
    client = await pool.connect();
    if (transaction) { await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN'); begun = true; }
    const result = await action(client);
    if (begun) { await client.query('COMMIT'); begun = false; }
    if (result?.afterCommit) void result.afterCommit().catch(() => undefined);
    return res.status(result?.status || 200).json(result?.body ?? result);
  } catch (error) {
    if (begun) await client.query('ROLLBACK').catch(() => undefined);
    const mapped = mapCajaFinancialLockError(error);
    if (mapped instanceof CuentaApiError || (Number.isInteger(mapped?.httpStatus)
      && mapped.httpStatus >= 400 && mapped.httpStatus < 500)) {
      return res.status(mapped.status || mapped.httpStatus).json({ error: true,
        code: mapped.code, message: mapped.publicMessage || mapped.message });
    }
    console.error('Error en cuentas abiertas:', error);
    return res.status(500).json({ error: true, code: 'CUENTA_ERROR_INTERNO', message: 'No se pudo completar la operacion de cuenta.' });
  } finally {
    client?.release();
  }
};

const readWriteHeader = (req, validate) => {
  const validation = validate(req.headers?.['idempotency-key']);
  if (!validation.ok) reject(validation.status || 400, validation.code, validation.message);
  return validation.value;
};

const reserve = async (client, req, { idUsuario, idSucursal, idSesionCaja, operacion, idCuenta = null, validate }) => {
  const idempotencyKey = readWriteHeader(req, validate);
  const requestHash = buildCuentaOperationHash({
    operacion, idCuentaAbierta: idCuenta, idSucursal, idUsuario, idSesionCaja, body: req.body
  });
  const operation = await reserveCuentaOperation(client, {
    idSucursal, idUsuario, idSesionCaja, operacion, idempotencyKey, requestHash, idCuentaAbierta: idCuenta
  });
  if (operation.conflict) reject(409, 'CUENTA_IDEMPOTENCY_CONFLICT', 'La clave ya fue usada con otra operacion o identidad.');
  if (operation.processing) return { response: { status: 202, body: { code: 'RETRY_SAME_KEY', message: 'Consulta el resultado con la misma clave.' } } };
  if (operation.replay) return { response: { status: operation.httpStatus, body: { ...operation.responseBody, idempotent_replay: true } } };
  return { idOperacion: operation.idOperacion };
};

const ensureOpenVersion = (row, version) => {
  if (row.estado !== 'ABIERTA') reject(409, 'CUENTA_CERRADA', 'La cuenta ya esta cerrada.');
  if (!parseId(version)) reject(400, 'CUENTA_VERSION_REQUERIDA', 'version debe ser un entero positivo.');
  if (Number(row.version) !== Number(version)) reject(409, 'CUENTA_VERSION_CONFLICT', 'La cuenta cambio; actualiza su detalle.');
};

const buildOrder = async (deps, client, req, account, scope, idUsuario, perf) => {
  if (!(await deps.hasColumn(client, 'detalle_pedido', 'configuracion_menu'))) {
    reject(409, 'CUENTA_SNAPSHOT_NO_DISPONIBLE', 'La base de datos aun no permite guardar el precio historico del consumo.');
  }
  const body = {
    ...req.body,
    id_sucursal: Number(account.id_sucursal),
    id_cliente: account.id_cliente,
    contexto: { canal: 'LOCAL', modalidad: 'CONSUMO_LOCAL' },
    pago_pendiente: { motivo: 'CLIENTE_EN_LOCAL' }
  };
  if (!Array.isArray(body.items) || body.items.length === 0) {
    reject(400, 'CUENTA_ITEMS_REQUERIDOS', 'La cuenta requiere al menos un item nuevo.');
  }
  if (req.body?.cuenta_dividida !== undefined || req.body?.delivery !== undefined) {
    reject(400, 'CUENTA_PAYLOAD_NO_ADMITIDO', 'La cuenta local no admite subcuentas ni delivery.');
  }
  const canApplyDiscount = await requestHasAnyPermission(req, ['VENTAS_DESCUENTO_APLICAR']);
  const canAuthorizeIncompleteComplementos = await requestHasAnyPermission(req, ['VENTAS_COMPLEMENTOS_INCOMPLETOS_AUTORIZAR']);
  const prepared = await deps.buildPedidoPendientePayload({
    client, body, userId: idUsuario, sucursalScope: scope,
    canApplyDiscount, canAuthorizeIncompleteComplementos, perf
  });
  if (!prepared.ok) reject(prepared.status, prepared.body?.code || 'CUENTA_PEDIDO_INVALIDO', prepared.body?.message || 'El consumo no es valido.');
  if (money(prepared.data.total) <= 0n) reject(400, 'CUENTA_TOTAL_INVALIDO', 'El consumo debe tener total positivo.');
  await deps.attachSalsaInventorySnapshotsToLines({
    client, lines: prepared.data.pedido_lines, idSucursal: prepared.data.id_sucursal
  });
  const created = await deps.createPedidoPendienteLegacyInTransaction({ client, pedidoPendiente: prepared.data, userId: idUsuario, ventasPerf: perf,
    captureHistoricalSnapshot: true });
  return { ...created, totalProductos: prepared.data.pedido_lines.reduce((total, line) => total + Number(line.cantidad ?? 1), 0) };
};

const newOrderPrintContext = (order) => ({
  numero_pedido: `PED-${String(order.idPedido).padStart(5, '0')}`,
  total_productos: order.totalProductos,
  requiere_cocina: order.responseBody.requiere_cocina === true,
  requiere_revision: order.responseBody.requiere_revision === true,
  accion_operativa: order.responseBody.accion_operativa || null,
  lineas_invalidas: Array.isArray(order.responseBody.lineas_invalidas) ? order.responseBody.lineas_invalidas : []
});

const insertHistory = (client, { idCuenta, idSucursal, type, idPedido = null, idFactura = null, idUsuario, version, detail = {} }) =>
  client.query(
    `INSERT INTO public.cuentas_abiertas_historial
       (id_cuenta_abierta,id_sucursal,tipo_evento,id_pedido,id_factura,id_usuario,version,detalle)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [idCuenta, idSucursal, type, idPedido, idFactura, idUsuario, version, JSON.stringify(detail)]
  );

const readCuentaLines = async (client, deps, idCuenta) => {
  const result = await client.query(
    `SELECT p.id_pedido,'PED-' || LPAD(p.id_pedido::text,GREATEST(5,LENGTH(p.id_pedido::text)),'0') AS numero_pedido,
            p.fecha_hora_pedido,e.descripcion AS estado_preparacion,
            dp.id_detalle_pedido,dp.id_producto,dp.id_receta,dp.cantidad,dp.observacion,
            COALESCE(dp.configuracion_menu->'cuenta_snapshot'->>'nombre_item',
              'Item historico #' || dp.id_detalle_pedido::text) AS nombre_item,
            (dp.configuracion_menu->'cuenta_snapshot'->>'precio_unitario') AS precio_unitario,
            dp.sub_total_pedido::text AS subtotal,dp.total_pedido::text AS total,
            COALESCE(d.monto_descuento,0)::text AS descuento,
            dp.configuracion_menu AS configuracion_menu
       FROM public.pedidos p
       JOIN public.estados_pedido e ON e.id_estado_pedido=p.id_estado_pedido
       JOIN public.detalle_pedido dp ON dp.id_pedido=p.id_pedido AND COALESCE(dp.estado,true)=true
       LEFT JOIN public.descuentos d ON d.id_descuento=dp.id_descuento
      WHERE p.id_cuenta_abierta=$1 ORDER BY p.id_pedido,dp.id_detalle_pedido`, [idCuenta]
  );
  const extras = await deps.fetchDetallePedidoExtras(client, result.rows.map((row) => row.id_detalle_pedido));
  return result.rows.map((row) => ({ ...row, extras: extras.get(Number(row.id_detalle_pedido)) || [] }));
};

export const registerCuentasAbiertasRoutes = (router, getDeps) => {
  router.post('/ventas/cuentas-abiertas', checkPermission(['VENTAS_CREAR']), (req, res) => {
    const deps = getDeps();
    return withClient(res, deps.pool, async (client) => {
      const idSucursal = parseId(req.body?.id_sucursal);
      const idSesionCaja = parseId(req.body?.id_sesion_caja);
      if (!idSucursal || !idSesionCaja) reject(400, 'CUENTA_CONTEXTO_REQUERIDO', 'id_sucursal e id_sesion_caja son obligatorios.');
      const { scope, idUsuario } = await loadContext(client, req, idSucursal);
      const operation = await reserve(client, req, {
        idUsuario, idSucursal, idSesionCaja, operacion: 'ABRIR', validate: deps.validatePedidoPendienteIdempotencyKeyHeader
      });
      if (operation.response) return operation.response;
      const referencia = req.body?.referencia === undefined || req.body?.referencia === null
        ? null : String(req.body.referencia).trim().slice(0, 120) || null;
      const idCliente = req.body?.id_cliente === undefined || req.body?.id_cliente === null
        ? null : parseId(req.body.id_cliente);
      if (req.body?.id_cliente != null && !idCliente) reject(400, 'CUENTA_CLIENTE_INVALIDO', 'id_cliente no es valido.');
      const perf = deps.createVentasPerfTracker();
      const provisional = { id_sucursal: idSucursal, id_cliente: idCliente };
      // Build first: all item, catalog, discount and active-cash validation is shared.
      const body = { ...req.body, referencia };
      const order = await buildOrder(deps, client, { ...req, body }, provisional, scope, idUsuario, perf);
      const inserted = await client.query(
        `INSERT INTO public.cuentas_abiertas
           (id_sucursal,id_cliente,referencia,id_usuario_apertura,id_sesion_caja_apertura)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [idSucursal, idCliente, referencia, idUsuario, idSesionCaja]
      );
      const account = inserted.rows[0];
      const idCuenta = Number(account.id_cuenta_abierta);
      await client.query('UPDATE public.pedidos SET id_cuenta_abierta=$2 WHERE id_pedido=$1', [order.idPedido, idCuenta]);
      await insertHistory(client, { idCuenta, idSucursal, type: 'APERTURA', idPedido: order.idPedido, idUsuario, version: 1,
        detail: { total_pedido: order.responseBody.total } });
      const totals = await readCuentaTotals(client, idCuenta);
      const responseBody = { ...accountDto(account, totals), id_pedido: order.idPedido, ...newOrderPrintContext(order),
        ...(order.responseBody.warning ? { warning: order.responseBody.warning } : {}) };
      await completeCuentaOperation(client, { idOperacion: operation.idOperacion, idCuentaAbierta: idCuenta,
        idPedido: order.idPedido, httpStatus: 201, responseBody });
      return { status: 201, body: responseBody };
    }, { transaction: true });
  });

  router.get('/ventas/cuentas-abiertas', checkPermission(['VENTAS_VER']), (req, res) => {
    const { pool } = getDeps();
    return withClient(res, pool, async (client) => {
      const idSucursal = parseId(req.query?.id_sucursal);
      if (!idSucursal) reject(400, 'CUENTA_SUCURSAL_REQUERIDA', 'id_sucursal es obligatorio.');
      await loadContext(client, req, idSucursal);
      const estado = req.query?.estado ? String(req.query.estado).toUpperCase() : 'ABIERTA';
      if (!['ABIERTA', 'CERRADA', 'TODAS'].includes(estado)) reject(400, 'CUENTA_ESTADO_INVALIDO', 'estado no es valido.');
      const page = req.query?.page === undefined ? 1 : parseId(req.query.page);
      const pageSize = req.query?.page_size === undefined ? 20 : parseId(req.query.page_size);
      if (!page || !pageSize || pageSize > 50) reject(400, 'CUENTA_PAGINACION_INVALIDA', 'page y page_size deben ser positivos; maximo 50.');
      const search = String(req.query?.q || '').trim().slice(0, 80);
      const orderCodeSearch = `EXISTS (SELECT 1 FROM public.pedidos ps
        WHERE ps.id_cuenta_abierta=ca.id_cuenta_abierta
          AND POSITION(LOWER($5) IN LOWER('PED-' || LPAD(ps.id_pedido::text,GREATEST(5,LENGTH(ps.id_pedido::text)),'0')))>0)`;
      const result = await client.query(
        `SELECT ca.*, COALESCE(SUM(ppc.monto_total),0)::text AS total,
                COALESCE(SUM(ppc.monto_pendiente),0)::text AS monto_pendiente,
                COUNT(p.id_pedido)::int AS pedidos_count,
                (SELECT 'PED-' || LPAD(first_order.id_pedido::text,GREATEST(5,LENGTH(first_order.id_pedido::text)),'0')
                   FROM public.pedidos first_order WHERE first_order.id_cuenta_abierta=ca.id_cuenta_abierta
                  ORDER BY first_order.id_pedido LIMIT 1) AS numero_pedido_inicial,
                f.id_factura, MAX(CONCAT_WS(' ', per.nombre, per.apellido)) AS nombre_cliente
           FROM public.cuentas_abiertas ca
           LEFT JOIN public.pedidos p ON p.id_cuenta_abierta=ca.id_cuenta_abierta
           LEFT JOIN public.pedidos_pago_control ppc ON ppc.id_pedido=p.id_pedido
           LEFT JOIN public.facturas f ON f.id_cuenta_abierta=ca.id_cuenta_abierta
           LEFT JOIN public.clientes c ON c.id_cliente=ca.id_cliente
           LEFT JOIN public.personas per ON per.id_persona=c.id_persona
          WHERE ca.id_sucursal=$1 AND ($2='TODAS' OR ca.estado=$2)
            AND ($5='' OR POSITION(LOWER($5) IN LOWER(COALESCE(ca.referencia,'')))>0
              OR ${orderCodeSearch}
              OR POSITION(LOWER($5) IN LOWER(CONCAT_WS(' ',per.nombre,per.apellido)))>0)
          GROUP BY ca.id_cuenta_abierta,f.id_factura
          ORDER BY ca.fecha_apertura DESC,ca.id_cuenta_abierta DESC LIMIT $3 OFFSET $4`,
        [idSucursal, estado, pageSize, (page - 1) * pageSize, search]
      );
      const count = await client.query(
        `SELECT COUNT(*)::int AS total FROM public.cuentas_abiertas ca
           LEFT JOIN public.clientes c ON c.id_cliente=ca.id_cliente
           LEFT JOIN public.personas per ON per.id_persona=c.id_persona
          WHERE ca.id_sucursal=$1 AND ($2='TODAS' OR ca.estado=$2)
            AND ($3='' OR POSITION(LOWER($3) IN LOWER(COALESCE(ca.referencia,'')))>0
              OR EXISTS (SELECT 1 FROM public.pedidos ps WHERE ps.id_cuenta_abierta=ca.id_cuenta_abierta
                AND POSITION(LOWER($3) IN LOWER('PED-' || LPAD(ps.id_pedido::text,GREATEST(5,LENGTH(ps.id_pedido::text)),'0')))>0)
              OR POSITION(LOWER($3) IN LOWER(CONCAT_WS(' ',per.nombre,per.apellido)))>0)`,
        [idSucursal,estado,search]);
      const summary = await client.query(
        `SELECT COUNT(*)::int AS cuentas_abiertas,
                COALESCE(SUM(account_balance.saldo),0)::text AS saldo_pendiente
           FROM public.cuentas_abiertas ca
           LEFT JOIN LATERAL (
             SELECT COALESCE(SUM(ppc.monto_pendiente),0) AS saldo
               FROM public.pedidos p JOIN public.pedidos_pago_control ppc ON ppc.id_pedido=p.id_pedido
              WHERE p.id_cuenta_abierta=ca.id_cuenta_abierta
           ) account_balance ON true
          WHERE ca.id_sucursal=$1 AND ca.estado='ABIERTA'`, [idSucursal]);
      return { body: { items: result.rows.map((row) => accountDto(row, row)),
        page, page_size: pageSize, total: count.rows[0].total,
        summary: summary.rows[0] } };
    }, { transaction: true, readOnly: true });
  });

  router.get('/ventas/cuentas-abiertas/metodos-pago', checkPermission(['VENTAS_VER']), (req, res) => {
    const { pool } = getDeps();
    return withClient(res, pool, async (client) => {
      const idSucursal = parseId(req.query?.id_sucursal);
      if (!idSucursal) reject(400, 'CUENTA_SUCURSAL_REQUERIDA', 'id_sucursal es obligatorio.');
      await loadContext(client, req, idSucursal);
      const result = await client.query(
        `SELECT id_metodo_pago,codigo,nombre,COALESCE(afecta_efectivo,false) AS afecta_efectivo
           FROM public.cat_metodos_pago WHERE COALESCE(estado,true)=true
          AND UPPER(TRIM(codigo)) IN ('EFECTIVO','TARJETA','TRANSFERENCIA')
          ORDER BY id_metodo_pago`
      );
      return { body: { items: result.rows } };
    }, { transaction: true, readOnly: true });
  });

  router.get('/ventas/cuentas-abiertas/idempotency-result', checkPermission(['VENTAS_CREAR']), (req, res) => {
    const deps = getDeps();
    return withClient(res, deps.pool, async (client) => {
      const idSucursal = parseId(req.query?.id_sucursal);
      const idSesionCaja = parseId(req.query?.id_sesion_caja);
      const idCuenta = req.query?.id_cuenta_abierta ? parseId(req.query.id_cuenta_abierta) : null;
      const operacion = String(req.query?.operation || '').toUpperCase();
      if (!idSucursal || !idSesionCaja || !['ABRIR','AGREGAR','COBRAR'].includes(operacion)
          || (operacion !== 'ABRIR' && !idCuenta)) {
        reject(400, 'CUENTA_RECOVERY_INVALIDO', 'Indica operacion, sucursal, sesion original y cuenta cuando corresponda.');
      }
      const { idUsuario } = await loadContext(client, req, idSucursal);
      const key = readWriteHeader(req, deps.validatePedidoPendienteIdempotencyKeyHeader);
      const found = await client.query(
        `SELECT operacion,id_sucursal,id_usuario,id_cuenta_abierta,id_sesion_caja_origen,status,http_status,response_body
           FROM public.cuentas_abiertas_operaciones
          WHERE idempotency_key=$1`,
        [key]
      );
      const row = found.rows[0];
      if (!row) return { status: 202, body: { code: 'RETRY_SAME_KEY', message: 'Reintenta la operacion original con la misma clave.' } };
      if (Number(row.id_sucursal) !== idSucursal || Number(row.id_usuario) !== idUsuario
          || row.operacion !== operacion || Number(row.id_sesion_caja_origen) !== idSesionCaja
          || (operacion !== 'ABRIR' && Number(row.id_cuenta_abierta) !== idCuenta)) {
        reject(409, 'CUENTA_IDEMPOTENCY_CONFLICT', 'La clave pertenece a otra identidad.');
      }
      if (row.status !== 'SUCCESS') return { status: 202, body: { code: 'RETRY_SAME_KEY', message: 'La operacion sigue en curso.' } };
      return { status: Number(row.http_status), body: { ...row.response_body, idempotent_replay: true } };
    });
  });

  router.get('/ventas/cuentas-abiertas/:id/precuenta', checkPermission(['VENTAS_VER']), (req, res) => {
    const deps = getDeps();
    const { pool } = deps;
    return withClient(res, pool, async (client) => {
      const idCuenta = parseId(req.params.id);
      if (!idCuenta) reject(400, 'CUENTA_ID_INVALIDO', 'id_cuenta_abierta no es valido.');
      const account = await accountRow(client, idCuenta);
      if (!account) reject(404, 'CUENTA_NO_ENCONTRADA', 'Cuenta no encontrada.');
      await loadContext(client, req, Number(account.id_sucursal));
      const lines = await readCuentaLines(client, deps, idCuenta);
      const totals = await readCuentaTotals(client,idCuenta);
      const amounts = await client.query(
        `SELECT
           (SELECT COALESCE(SUM(p.sub_total),0)::text FROM public.pedidos p
             WHERE p.id_cuenta_abierta=$1) AS subtotal,
           (SELECT COALESCE(SUM(p.isv),0)::text FROM public.pedidos p
             WHERE p.id_cuenta_abierta=$1) AS impuestos,
           (SELECT COALESCE(SUM(d.monto_descuento),0)::text
              FROM public.pedidos p
              JOIN public.detalle_pedido dp ON dp.id_pedido=p.id_pedido AND COALESCE(dp.estado,true)=true
              JOIN public.descuentos d ON d.id_descuento=dp.id_descuento
             WHERE p.id_cuenta_abierta=$1) AS descuentos`,[idCuenta]);
      const ids = [...new Set(lines.map((row)=>Number(row.id_pedido)))];
      return { body: { ...accountDto({ ...account,
          numero_pedido_inicial: ids[0] ? `PED-${String(ids[0]).padStart(5, '0')}` : null },totals),
        pedidos:ids, items: lines,
        subtotal:amounts.rows[0].subtotal,descuentos:amounts.rows[0].descuentos,
        impuestos:amounts.rows[0].impuestos,total:totals.total,
        monto_pendiente:totals.monto_pendiente,leyenda:'Precuenta no fiscal' } };
    }, { transaction: true, readOnly: true });
  });

  router.get('/ventas/cuentas-abiertas/:id', checkPermission(['VENTAS_VER']), (req, res) => {
    const deps = getDeps();
    const { pool } = deps;
    return withClient(res, pool, async (client) => {
      const idCuenta = parseId(req.params.id);
      if (!idCuenta) reject(400, 'CUENTA_ID_INVALIDO', 'id_cuenta_abierta no es valido.');
      const account = await accountRow(client,idCuenta);
      if (!account) reject(404, 'CUENTA_NO_ENCONTRADA', 'Cuenta no encontrada.');
      await loadContext(client,req,Number(account.id_sucursal));
      const [totals, orders, history, invoice, lines] = await Promise.all([
        readCuentaTotals(client,idCuenta),
        client.query(`SELECT p.id_pedido,'PED-' || LPAD(p.id_pedido::text,GREATEST(5,LENGTH(p.id_pedido::text)),'0') AS numero_pedido,
                             p.fecha_hora_pedido,p.total::text AS total,p.estado_pago,
                             e.descripcion AS estado_preparacion,
                             ppc.monto_pendiente::text AS monto_pendiente,
                             ep.codigo AS estado_pago_control,ep.nombre AS estado_pago_nombre
                        FROM public.pedidos p JOIN public.pedidos_pago_control ppc ON ppc.id_pedido=p.id_pedido
                        JOIN public.estados_pedido e ON e.id_estado_pedido=p.id_estado_pedido
                        LEFT JOIN public.cat_pedidos_estados_pago ep ON ep.id_estado_pago_pedido=ppc.id_estado_pago_pedido
                       WHERE p.id_cuenta_abierta=$1 ORDER BY p.id_pedido`,[idCuenta]),
        client.query(`SELECT tipo_evento,id_pedido,id_factura,id_usuario,version,detalle,fecha_evento
                        FROM public.cuentas_abiertas_historial WHERE id_cuenta_abierta=$1 ORDER BY id_evento`,[idCuenta]),
        client.query(`SELECT id_factura,codigo_venta FROM public.facturas WHERE id_cuenta_abierta=$1`,[idCuenta]),
        readCuentaLines(client,deps,idCuenta)
      ]);
      return { body: { ...accountDto({ ...account,id_factura:invoice.rows[0]?.id_factura,
          numero_pedido_inicial: orders.rows[0]?.numero_pedido },totals),
        pedidos:orders.rows.map((row) => ({ ...row, items: lines.filter((line) => Number(line.id_pedido) === Number(row.id_pedido)) })),
        historial:history.rows,codigo_venta:invoice.rows[0]?.codigo_venta || null } };
    }, { transaction: true, readOnly: true });
  });

  router.post('/ventas/cuentas-abiertas/:id/consumos', checkPermission(['VENTAS_CREAR']), (req, res) => {
    const deps = getDeps();
    return withClient(res, deps.pool, async (client) => {
      const idCuenta = parseId(req.params.id), idSucursal = parseId(req.body?.id_sucursal);
      const idSesionCaja = parseId(req.body?.id_sesion_caja);
      if (!idCuenta || !idSucursal || !idSesionCaja) reject(400,'CUENTA_CONTEXTO_REQUERIDO','Cuenta, sucursal y sesion de caja son obligatorios.');
      const { scope,idUsuario } = await loadContext(client,req,idSucursal);
      const operation = await reserve(client,req,{ idUsuario,idSucursal,idSesionCaja,operacion:'AGREGAR',idCuenta,
        validate:deps.validatePedidoPendienteIdempotencyKeyHeader });
      if (operation.response) return operation.response;
      const account = await accountRow(client,idCuenta,{lock:true});
      if (!account || Number(account.id_sucursal)!==idSucursal) reject(404,'CUENTA_NO_ENCONTRADA','Cuenta no encontrada en la sucursal.');
      ensureOpenVersion(account,req.body?.version);
      const perf = deps.createVentasPerfTracker();
      const order = await buildOrder(deps,client,req,account,scope,idUsuario,perf);
      await client.query('UPDATE public.pedidos SET id_cuenta_abierta=$2 WHERE id_pedido=$1',[order.idPedido,idCuenta]);
      const updated = await client.query('UPDATE public.cuentas_abiertas SET version=version+1 WHERE id_cuenta_abierta=$1 RETURNING *',[idCuenta]);
      const version = Number(updated.rows[0].version);
      await insertHistory(client,{idCuenta,idSucursal,type:'CONSUMO',idPedido:order.idPedido,idUsuario,version,
        detail:{total_pedido:order.responseBody.total}});
      const totals = await readCuentaTotals(client,idCuenta);
      const responseBody = { ...accountDto(updated.rows[0],totals),id_pedido:order.idPedido,...newOrderPrintContext(order),
        ...(order.responseBody.warning ? {warning:order.responseBody.warning}: {}) };
      await completeCuentaOperation(client,{idOperacion:operation.idOperacion,idCuentaAbierta:idCuenta,
        idPedido:order.idPedido,httpStatus:201,responseBody});
      return {status:201,body:responseBody};
    },{transaction:true});
  });

  router.post('/ventas/cuentas-abiertas/:id/cobrar', checkPermission(['VENTAS_CREAR']), (req, res) => {
    const deps = getDeps();
    return withClient(res, deps.pool, async (client) => {
      const idCuenta=parseId(req.params.id),idSucursal=parseId(req.body?.id_sucursal),idSesionCaja=parseId(req.body?.id_sesion_caja);
      if (!idCuenta || !idSucursal || !idSesionCaja) reject(400,'CUENTA_CONTEXTO_REQUERIDO','Cuenta, sucursal y sesion de caja son obligatorios.');
      const {scope,idUsuario}=await loadContext(client,req,idSucursal);
      const operation=await reserve(client,req,{idUsuario,idSucursal,idSesionCaja,operacion:'COBRAR',idCuenta,
        validate:deps.validatePedidoPendienteIdempotencyKeyHeader});
      if(operation.response) return operation.response;
      const account=await accountRow(client,idCuenta,{lock:true});
      if(!account || Number(account.id_sucursal)!==idSucursal) reject(404,'CUENTA_NO_ENCONTRADA','Cuenta no encontrada en la sucursal.');
      ensureOpenVersion(account,req.body?.version);
      const orders=await client.query(
        `SELECT p.id_pedido,p.total,p.isv,p.estado_pago,p.id_cliente,p.id_sucursal,
                e.descripcion AS estado_pedido_descripcion,
                ppc.id_pedido_pago_control,ppc.monto_total,ppc.monto_pagado,ppc.monto_pendiente,
                ppc.id_factura,ep.codigo AS estado_pago_codigo
           FROM public.pedidos p
           JOIN public.estados_pedido e ON e.id_estado_pedido=p.id_estado_pedido
           JOIN public.pedidos_pago_control ppc ON ppc.id_pedido=p.id_pedido
           JOIN public.cat_pedidos_estados_pago ep ON ep.id_estado_pago_pedido=ppc.id_estado_pago_pedido
          WHERE p.id_cuenta_abierta=$1 ORDER BY p.id_pedido FOR UPDATE OF p,ppc`,[idCuenta]);
      if(!orders.rowCount) reject(409,'CUENTA_SIN_CONSUMOS','La cuenta no tiene consumos.');
      const ids=orders.rows.map((row)=>Number(row.id_pedido));
      const division=await client.query('SELECT 1 FROM public.ventas_cuenta_divisiones WHERE id_pedido=ANY($1::int[]) LIMIT 1',[ids]);
      const previous=await client.query('SELECT 1 FROM public.facturas WHERE id_pedido=ANY($1::int[]) OR id_cuenta_abierta=$2 LIMIT 1',[ids,idCuenta]);
      if(division.rowCount || previous.rowCount) reject(409,'CUENTA_PEDIDOS_MODIFICADOS','Un pedido ya tiene division o factura.');
      let totalCents=0n;
      for(const row of orders.rows){
        const value=money(row.total);
        const orderState=String(row.estado_pedido_descripcion||'').toUpperCase().replace(/[\s-]+/g,'_');
        if(Number(row.id_sucursal)!==idSucursal || String(row.estado_pago_codigo).trim().toUpperCase()!=='PENDIENTE_PAGO'
          || ['CANCELADO','ANULADO','CANCELADO_POR_NO_PAGO','CANCELADO_TIMEOUT'].includes(orderState)
          || money(row.monto_total)!==value || money(row.monto_pendiente)!==value
          || money(row.monto_pagado)!==0n || row.id_factura) {
          reject(409,'CUENTA_PEDIDOS_MODIFICADOS','El saldo de un pedido ya no coincide.');
        }
        totalCents+=value;
      }
      if(totalCents<=0n) reject(409,'CUENTA_TOTAL_INVALIDO','El total pendiente debe ser positivo.');
      if(totalCents>999999999999n) reject(409,'CUENTA_TOTAL_FUERA_DE_RANGO','El total supera el limite del cobro.');
      const session=await deps.resolveCajaSession({client,idSucursal,idUsuario,idSesionCaja,isSuperAdmin:Boolean(scope.isSuperAdmin)});
      if(!session.ok) reject(session.reason==='SESSION_SCOPE_MISMATCH'?403:409,session.reason||'NO_ACTIVE_SESSION','Se requiere una sesion de caja activa.');
      await deps.lockCajaFinancialSession(client,session.data.id_sesion_caja);
      const caja=await deps.validateCajaSessionOpenForFinancialWrite({client,idSesionCaja:session.data.id_sesion_caja,
        idCaja:session.data.id_caja,idSucursal,idUsuario});
      const splitRequested=req.body?.pagos_divididos!==undefined;
      if(splitRequested && (req.body?.id_metodo_pago!==undefined || req.body?.monto_recibido!==undefined
        || req.body?.referencia_pago!==undefined || req.body?.referencia!==undefined))
        reject(400,'CUENTA_PAGOS_MEZCLADOS','Usa pagos divididos o un pago único.');
      const rawPayments=splitRequested?req.body.pagos_divididos:[{
        id_metodo_pago:req.body?.id_metodo_pago,monto:formatCuentaMoney(totalCents),
        monto_recibido:req.body?.monto_recibido,referencia_pago:req.body?.referencia_pago ?? req.body?.referencia
      }];
      if(!Array.isArray(rawPayments) || (splitRequested && (rawPayments.length<2 || rawPayments.length>12)))
        reject(400,'CUENTA_PAGOS_DIVIDIDOS_INVALIDOS','Se requieren entre 2 y 12 pagos divididos.');
      const payments=[];
      let appliedCents=0n, receivedCashCents=0n, changeCents=0n;
      for(let index=0;index<rawPayments.length;index++){
        const raw=rawPayments[index];
        if(!raw || typeof raw!=='object' || Array.isArray(raw))
          reject(400,'CUENTA_PAGO_INVALIDO','Cada pago debe ser un objeto.');
        const amount=parseCuentaMoneyCents(raw.monto);
        if(amount===null || amount<=0n || amount>totalCents)
          reject(400,'CUENTA_MONTO_PAGO_INVALIDO','Cada pago debe tener un monto positivo dentro del saldo.');
        const method=await deps.resolveMetodoPagoRegistroPedido(client,{idMetodoPago:raw.id_metodo_pago});
        if(!method) reject(400,'CUENTA_METODO_INVALIDO','El metodo de pago no esta disponible.');
        const isCash=deps.parseBooleanish(method.afecta_efectivo);
        const reference=deps.normalizePedidoTextNoSlice(raw.referencia_pago ?? raw.referencia);
        if(reference && reference.length>100) reject(400,'CUENTA_REFERENCIA_LARGA','La referencia de pago supera 100 caracteres.');
        if(!isCash && !reference) reject(400,'CUENTA_REFERENCIA_REQUERIDA','El pago requiere referencia.');
        const cash=isCash?parseCuentaMoneyCents(raw.monto_recibido):null;
        if(isCash && (cash===null || cash<amount)) reject(400,'CUENTA_EFECTIVO_INSUFICIENTE','El efectivo recibido debe cubrir su pago.');
        if(isCash && cash>9999999999n) reject(400,'CUENTA_EFECTIVO_FUERA_DE_RANGO','El efectivo recibido supera el limite de factura.');
        if(!isCash && raw.monto_recibido!==undefined) reject(400,'CUENTA_EFECTIVO_NO_ADMITIDO','Este metodo no recibe efectivo.');
        const etiqueta=splitRequested?deps.normalizePedidoTextNoSlice(raw.etiqueta):null;
        if(etiqueta && etiqueta.length>80) reject(400,'CUENTA_ETIQUETA_LARGA','La etiqueta supera 80 caracteres.');
        payments.push({method,amount,reference,cash,etiqueta:etiqueta||`Persona ${index+1}`});
        appliedCents+=amount;
        if(isCash){receivedCashCents+=cash;changeCents+=cash-amount;}
      }
      if(appliedCents!==totalCents) reject(400,'CUENTA_PAGOS_NO_CUADRAN','La suma de los pagos debe coincidir exactamente con el saldo.');
      if(receivedCashCents>9999999999n || changeCents>9999999999n)
        reject(400,'CUENTA_EFECTIVO_FUERA_DE_RANGO','El efectivo total supera el limite de factura.');
      const applied=formatCuentaMoney(totalCents);
      const received=receivedCashCents>0n?formatCuentaMoney(receivedCashCents):null;
      const change=formatCuentaMoney(changeCents);
      const paidCatalog=await client.query(
        `SELECT id_estado_pago_pedido FROM public.cat_pedidos_estados_pago
          WHERE UPPER(TRIM(codigo))='PAGADO_CONFIRMADO' AND COALESCE(estado,true)=true LIMIT 1`);
      if(!paidCatalog.rowCount) reject(409,'CUENTA_ESTADO_PAGO_FALTANTE','Falta el estado de pago confirmado.');
      await client.query("SELECT set_config('jonnys.cuenta_cierre_id',$1,true)",[String(idCuenta)]);
      const perf=deps.createVentasPerfTracker();
      const code=await deps.generarCodigoDocumento({client,idSucursal,tipoDocumento:'VENTA',perf});
      const invoice=await client.query(
        `INSERT INTO public.facturas
          (id_caja,id_pedido,id_cuenta_abierta,id_sucursal,id_usuario,id_cliente,codigo_venta,
           fecha_operacion,efectivo_entregado,cambio,fecha_hora_facturacion,isv_15,isv_18,id_sesion_caja)
         VALUES ($1,NULL,$2,$3,$4,$5,$6,$7::date,$8,$9,(NOW() AT TIME ZONE 'America/Tegucigalpa'),$10,0,$11)
         RETURNING id_factura`,
        [Number(caja.id_caja),idCuenta,idSucursal,idUsuario,account.id_cliente,code.codigo,code.fecha_operacion,
         received,change,formatCuentaMoney(orders.rows.reduce((sum,row)=>sum+money(row.isv||0),0n)),idSesionCaja]);
      const idFactura=Number(invoice.rows[0].id_factura);
      const config=await deps.obtenerConfigFacturacionParaVenta(client,idSucursal);
      await deps.aplicarSnapshotEnFactura(client,idFactura,config.snapshot,config.idConfig);
      for(const payment of payments) await client.query(
        `INSERT INTO public.facturas_cobros
          (id_factura,id_sesion_caja,id_caja,id_sucursal,id_usuario_ejecutor,id_metodo_pago,monto,referencia,
           observacion,id_cuenta_division,fecha_cobro,fecha_creacion)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,(NOW() AT TIME ZONE 'America/Tegucigalpa'),(NOW() AT TIME ZONE 'America/Tegucigalpa'))`,
        [idFactura,idSesionCaja,Number(caja.id_caja),idSucursal,idUsuario,Number(payment.method.id_metodo_pago),
         formatCuentaMoney(payment.amount),payment.reference,
         deps.normalizePedidoText(splitRequested?payment.etiqueta:req.body?.observacion_pago,200)]);
      const detail=await client.query(
        `SELECT dp.id_pedido,dp.id_detalle_pedido,dp.sub_total_pedido,dp.total_pedido,dp.id_producto,
                dp.id_descuento,dp.id_receta,dp.cantidad,dp.observacion,dp.configuracion_menu,
                dp.configuracion_menu->'cuenta_snapshot'->>'nombre_item' AS nombre_item,
                NULLIF(dp.configuracion_menu->'cuenta_snapshot'->>'precio_unitario','')::numeric AS precio_unitario,
                NULLIF(dp.configuracion_menu->'cuenta_snapshot'->>'subtotal_extras','')::numeric AS subtotal_extras,
                NULLIF(dp.configuracion_menu->'cuenta_snapshot'->>'descuento_linea','')::numeric AS descuento_linea,
                NULLIF(dp.configuracion_menu->'cuenta_snapshot'->>'descuento_global','')::numeric AS descuento_global,
                NULLIF(dp.configuracion_menu->'cuenta_snapshot'->>'id_descuento_catalogo_linea','')::int AS id_descuento_catalogo_linea,
                NULLIF(dp.configuracion_menu->'cuenta_snapshot'->>'id_descuento_catalogo_global','')::int AS id_descuento_catalogo_global
           FROM public.detalle_pedido dp
          WHERE dp.id_pedido=ANY($1::int[]) AND COALESCE(dp.estado,true)=true
          ORDER BY dp.id_pedido,dp.id_detalle_pedido FOR UPDATE OF dp`,[ids]);
      if(!detail.rowCount) reject(409,'CUENTA_DETALLE_VACIO','No hay detalle de consumo.');
      if(detail.rows.some((row)=>!row.nombre_item || row.precio_unitario === null))
        reject(409,'CUENTA_SNAPSHOT_INCOMPLETO','Un consumo carece de su precio o nombre historico.');
      const extras=await deps.fetchDetallePedidoExtras(client,detail.rows.map((row)=>row.id_detalle_pedido));
      for(const idPedido of ids){
        const rows=detail.rows.filter((row)=>Number(row.id_pedido)===idPedido)
          .map((row)=>({...row,origen_factura:'CUENTA_ABIERTA',extras_detalle:extras.get(Number(row.id_detalle_pedido))||[]}));
        if(!rows.length) reject(409,'CUENTA_DETALLE_VACIO','Un pedido no tiene detalle de consumo.');
        const inserted=await deps.insertDetalleFacturasDesdePedidoBatch({client,idFactura,idPedido,rows});
        const invoiceDetailByOrderDetail=new Map((inserted.inserted||[]).map((row)=>[
          Number(row.id_detalle_pedido),Number(row.id_detalle_factura)
        ]));
        if(rows.some((row)=>!invoiceDetailByOrderDetail.get(Number(row.id_detalle_pedido))))
          reject(409,'CUENTA_FACTURA_ORIGEN_INCOMPLETO','El detalle fiscal no conserva todos los pedidos de origen.');
        const extrasCount=rows.reduce((count,row)=>count+(row.extras_detalle?.length||0),0);
        if(extrasCount){
          const copied=await deps.insertDetalleFacturaExtrasBatch({client,
            detailRows:rows.map((row)=>({line:{extras_detalle:row.extras_detalle},
              pedidoRef:{id_detalle_pedido:row.id_detalle_pedido}})),
            insertedRows:rows.map((row)=>({id_detalle_pedido:row.id_detalle_pedido,
              id_detalle_factura:invoiceDetailByOrderDetail.get(Number(row.id_detalle_pedido))}))
          });
          if(copied!==extrasCount) reject(409,'CUENTA_FACTURA_EXTRAS_INCOMPLETOS','La factura no conserva todos los extras.');
        }
      }
      const detailTotal=await client.query('SELECT COALESCE(SUM(total_detalle),0)::text AS total FROM public.detalle_facturas WHERE id_factura=$1',[idFactura]);
      if(money(detailTotal.rows[0].total)!==totalCents) reject(409,'CUENTA_FACTURA_NO_CUADRA','El detalle no cuadra con el total pendiente.');
      for(const row of orders.rows){
        await client.query(
          `UPDATE public.pedidos_pago_control
              SET id_estado_pago_pedido=$2,monto_pagado=monto_total,monto_pendiente=0,
                  fecha_pago_confirmado=(NOW() AT TIME ZONE 'America/Tegucigalpa'),
                  id_usuario_confirma_pago=$3,id_sesion_caja_pago=$4,id_factura=$5,
                  fecha_actualizacion=(NOW() AT TIME ZONE 'America/Tegucigalpa')
            WHERE id_pedido_pago_control=$1`,
          [row.id_pedido_pago_control,paidCatalog.rows[0].id_estado_pago_pedido,idUsuario,idSesionCaja,idFactura]);
        await deps.updatePedidoLegacyPagoConfirmado({client,idPedido:Number(row.id_pedido),userId:idUsuario});
      }
      const updated=await client.query(
        `UPDATE public.cuentas_abiertas
            SET estado='CERRADA',version=version+1,total_cierre=$2,id_usuario_cierre=$3,
                id_sesion_caja_cierre=$4,fecha_cierre=(NOW() AT TIME ZONE 'America/Tegucigalpa')
          WHERE id_cuenta_abierta=$1 RETURNING *`,[idCuenta,applied,idUsuario,idSesionCaja]);
      const version=Number(updated.rows[0].version);
      await insertHistory(client,{idCuenta,idSucursal,type:'COBRO',idFactura,idUsuario,version,
        detail:{id_pedidos:ids,total_aplicado:applied,monto_recibido:received,cambio:change,
          ...(splitRequested?{pagos_divididos:payments.map((payment)=>({etiqueta:payment.etiqueta,
            monto:formatCuentaMoney(payment.amount),id_metodo_pago:Number(payment.method.id_metodo_pago),
            referencia_pago:payment.reference}))}:{id_metodo_pago:Number(payments[0].method.id_metodo_pago),
            referencia_pago:payments[0].reference})}});
      await deps.reservePaidInvoiceAccumulation({client,idFactura});
      const responseBody={...accountDto({...updated.rows[0],id_factura:idFactura}),
        id_factura:idFactura,codigo_venta:code.codigo,id_pedidos:ids,
        metodo_pago:splitRequested?'MIXTO':payments[0].method.codigo||null,
        ...(splitRequested?{pagos_divididos:payments.map((payment)=>({etiqueta:payment.etiqueta,
          monto:formatCuentaMoney(payment.amount),id_metodo_pago:Number(payment.method.id_metodo_pago),
          metodo_pago:payment.method.codigo||null}))}:{}),
        monto_aplicado:applied,monto_recibido:received,cambio:change};
      await completeCuentaOperation(client,{idOperacion:operation.idOperacion,idCuentaAbierta:idCuenta,
        idFactura,httpStatus:201,responseBody});
      return {status:201,body:responseBody,afterCommit:()=>deps.notifyPaidInvoice({idFactura})};
    },{transaction:true});
  });
};
