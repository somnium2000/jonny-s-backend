import { ESTADO_PEDIDO_CODES } from '../constants.js';
import { normalizeTextKey } from '../utils/parseUtils.js';
import { resolveEstadoPedidoIdByCode } from './catalogLookupService.js';

const createReversionEligibilityError = (httpStatus, code, message) => {
  const error = new Error(message);
  error.httpStatus = httpStatus;
  error.code = code;
  error.publicMessage = message;
  return error;
};

const resolvePedidoStateCode = (descripcion) => {
  const normalized = normalizeTextKey(descripcion);
  for (const [code, aliases] of Object.entries(ESTADO_PEDIDO_CODES)) {
    if (aliases.has(normalized)) return code;
  }
  return null;
};

/**
 * Bloquea y carga el contexto operativo del pedido asociado. El avance de
 * Cocina no impide la reversion financiera: este contexto alimenta la
 * politica unica de inventario por linea.
 */
export const resolvePedidoReversionContext = async ({ client, idPedido, forUpdate = true }) => {
  const pedidoId = Number.isSafeInteger(Number(idPedido)) && Number(idPedido) > 0
    ? Number(idPedido)
    : null;
  if (!pedidoId) return null;

  const result = await client.query(
    `
      SELECT
        p.id_pedido,
        p.en_preparacion_at,
        ep.descripcion AS estado_descripcion
      FROM public.pedidos p
      LEFT JOIN public.estados_pedido ep ON ep.id_estado_pedido = p.id_estado_pedido
      WHERE p.id_pedido = $1
      ${forUpdate ? 'FOR UPDATE OF p' : ''}
    `,
    [pedidoId]
  );

  if (!result.rowCount) return null;

  const pedido = result.rows[0];
  const stateCode = resolvePedidoStateCode(pedido.estado_descripcion);
  const preparacionIniciada = Boolean(
    pedido.en_preparacion_at
    || ['EN_PREPARACION', 'LISTO_PARA_ENTREGA', 'COMPLETADO', 'NO_ENTREGADO'].includes(stateCode)
  );

  return {
    id_pedido: pedidoId,
    estado: stateCode || 'DESCONOCIDO',
    en_preparacion_at: pedido.en_preparacion_at,
    preparacion_iniciada: preparacionIniciada
  };
};

export const resolveFacturaPedidoContexts = async ({ client, factura, lines, forUpdate = true }) => {
  const accountId = Number(factura?.id_cuenta_abierta || 0);
  const origins = [...new Set((Array.isArray(lines) ? lines : [])
    .map((line) => Number(line.id_pedido_origen || 0)).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!accountId) {
    const context = await resolvePedidoReversionContext({ client, idPedido: factura?.id_pedido, forUpdate });
    return new Map(context ? [[Number(context.id_pedido), context]] : []);
  }
  if (!origins.length || (lines || []).some((line) => !origins.includes(Number(line.id_pedido_origen)))) {
    throw createReversionEligibilityError(409, 'VENTAS_REVERSION_CUENTA_ORIGEN_INCOMPLETO',
      'El origen de una linea de la cuenta no esta completo.');
  }
  const rows = await client.query(
    `SELECT id_pedido,id_cuenta_abierta,id_sucursal FROM public.pedidos
      WHERE id_pedido=ANY($1::int[]) ORDER BY id_pedido ${forUpdate ? 'FOR UPDATE' : ''}`, [origins]
  );
  if (rows.rowCount !== origins.length || rows.rows.some((row) =>
    Number(row.id_cuenta_abierta) !== accountId || Number(row.id_sucursal) !== Number(factura.id_sucursal))) {
    throw createReversionEligibilityError(409, 'VENTAS_REVERSION_CUENTA_ORIGEN_INVALIDO',
      'Una linea no pertenece a la cuenta y sucursal facturadas.');
  }
  const contexts = new Map();
  for (const idPedido of origins.sort((a,b)=>a-b)) {
    contexts.set(idPedido, await resolvePedidoReversionContext({ client,idPedido,forUpdate }));
  }
  return contexts;
};

// Alias conservado para no romper importadores existentes. Ya no rechaza por
// estado de Cocina; devuelve el contexto bloqueado del pedido.
export const assertPedidoEligibleForReversion = resolvePedidoReversionContext;

export const resolveCancelledEstadoPedidoIdOrThrow = async (client) => {
  const idEstadoCancelado = await resolveEstadoPedidoIdByCode(client, 'CANCELADO');
  if (!idEstadoCancelado) {
    throw createReversionEligibilityError(
      409,
      'VENTAS_REVERSION_ESTADO_CANCELADO_NO_CONFIGURADO',
      'El estado CANCELADO de pedidos no está configurado en este entorno.'
    );
  }
  return Number(idEstadoCancelado);
};
