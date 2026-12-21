import { validatePedidoPendienteIdempotencyKeyHeader } from '../services/ventasRpcRoutingService.js';
import { isPlainObject, parseOptionalPositiveInt } from '../utils/parseUtils.js';

export const createVentasRecoveryHandler = ({
  pool, resolveRequestUserSucursalScope, resolveCajaSession, normalizePedidoText, logger = console
}) => async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const validation = validatePedidoPendienteIdempotencyKeyHeader(req.headers?.['idempotency-key']);
  if (!validation.ok) {
    return res.status(400).json({ error: true, code: 'VENTAS_IDEMPOTENCY_KEY_INVALIDA', message: 'Idempotency-Key invalida.' });
  }
  const operation = String(req.query?.operation || '').trim();
  const idSucursal = parseOptionalPositiveInt(req.query?.id_sucursal);
  const idSesionCaja = parseOptionalPositiveInt(req.query?.id_sesion_caja);
  const allowedOperations = new Set([
    'POST /ventas',
    'POST /ventas/pedidos-pendientes',
    'POST /ventas/pedidos/:id/registrar-pago'
  ]);
  if (!allowedOperations.has(operation) || !idSucursal || !idSesionCaja) {
    return res.status(400).json({ error: true, code: 'VENTAS_IDEMPOTENCY_SCOPE_INVALIDO', message: 'El scope de recuperacion es invalido.' });
  }

  // Solo categorías conocidas. No registrar la clave, el carrito, el pago ni datos de contacto.
  const event = req.query?.client_event;
  const diagnostic = ['REQUEST_TIMEOUT', 'FETCH_ERROR', 'INCOMPLETE_RESPONSE', 'HTTP_ERROR',
    'VERIFY', 'CART_CHANGED', 'PROCESSING', 'CONFLICT'].includes(event);
  let client;
  try {
    client = await pool.connect();
    const scope = await resolveRequestUserSucursalScope(req, client);
    const idUsuario = parseOptionalPositiveInt(scope.idUsuario);
    const session = await resolveCajaSession({
      client,
      idSucursal,
      idUsuario,
      idSesionCaja,
      isSuperAdmin: Boolean(scope?.isSuperAdmin)
    });
    if (!idUsuario || !session.ok) return res.status(404).json({ status: 'NOT_FOUND' });

    const report = (outcome) => {
      if (diagnostic) logger.warn('[ventas] verificacion de caja', {
        event, outcome, operation, sucursal: idSucursal, sesion: idSesionCaja
      });
    };
    const result = await client.query(
      `
        SELECT vik.operation, vik.status, vik.http_status, vik.id_pedido, vik.id_factura,
               vik.response_body
        FROM public.ventas_idempotency_keys vik
        LEFT JOIN public.facturas f ON f.id_factura = vik.id_factura
        WHERE vik.idempotency_key = $1
          AND vik.id_usuario = $2
          AND vik.id_sucursal = $3
          AND COALESCE(vik.id_sesion_caja, f.id_sesion_caja) = $4
        LIMIT 1
      `,
      [validation.value, idUsuario, idSucursal, idSesionCaja]
    );
    const row = result.rows?.[0];
    const finish = (httpStatus, status, extra = {}) => {
      report(status);
      return res.status(httpStatus).json({ status, ...extra });
    };
    if (!row) return finish(404, 'NOT_FOUND');
    if (row.operation !== operation) return finish(409, 'CONFLICT');
    const storedStatus = String(row.status || '').trim().toUpperCase();
    if (storedStatus === 'IN_PROGRESS') return finish(200, 'PROCESSING');
    if (storedStatus === 'FAILED') return finish(200, 'FAILED', { http_status: row.http_status || null });
    if (storedStatus !== 'SUCCESS') return finish(409, 'UNKNOWN');
    const body = isPlainObject(row.response_body) ? row.response_body : {};
    const pedido = parseOptionalPositiveInt(row.id_pedido ?? body.id_pedido);
    const factura = parseOptionalPositiveInt(row.id_factura ?? body.id_factura);
    if (!Number.isSafeInteger(pedido) || (factura != null && !Number.isSafeInteger(factura))
      || (body.id_sucursal != null && Number(body.id_sucursal) !== idSucursal)
      || (operation !== 'POST /ventas/pedidos-pendientes' && !factura)
      || (body.id_pedido != null && Number(body.id_pedido) !== pedido)
      || (body.id_factura != null && Number(body.id_factura) !== factura)
      || (body.id_sesion_caja != null && Number(body.id_sesion_caja) !== idSesionCaja)) {
      return finish(409, 'CONFLICT');
    }
    return finish(200, 'SUCCESS', {
      id_pedido: pedido,
      id_factura: factura,
      codigo_venta: normalizePedidoText(body.codigo_venta ?? body.numero_venta, 80),
      http_status: Number(row.http_status || 200),
      response_body: {
        id_pedido: pedido,
        id_factura: factura,
        codigo_venta: normalizePedidoText(body.codigo_venta ?? body.numero_venta, 80),
        requiere_cocina: body.requiere_cocina ?? null,
        requiere_revision: body.requiere_revision ?? null,
        accion_operativa: normalizePedidoText(body.accion_operativa, 40),
        estado_pago: normalizePedidoText(body.estado_pago, 40),
        id_cuenta_division: parseOptionalPositiveInt(body.id_cuenta_division) || null,
        monto_pagado: body.monto_pagado != null && Number.isFinite(Number(body.monto_pagado)) ? Number(body.monto_pagado) : null,
        monto_pendiente: body.monto_pendiente != null && Number.isFinite(Number(body.monto_pendiente)) ? Number(body.monto_pendiente) : null,
        id_sesion_caja: parseOptionalPositiveInt(body.id_sesion_caja) || idSesionCaja
      }
    });
  } catch (err) {
    logger.error('Error consultando resultado idempotente financiero:', { code: err?.code || null });
    return res.status(500).json({ error: true, message: 'No se pudo consultar el resultado de la operacion.' });
  } finally {
    client?.release();
  }
};
