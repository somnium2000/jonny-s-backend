import { createHash } from 'node:crypto';

const stableStringify = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
};

export const buildCuentaOperationHash = ({ operacion, idCuentaAbierta, idSucursal, idUsuario, idSesionCaja, body }) =>
  createHash('sha256').update(stableStringify({
    operacion,
    id_cuenta_abierta: idCuentaAbierta || null,
    id_sucursal: idSucursal,
    id_usuario: idUsuario,
    id_sesion_caja: idSesionCaja,
    body
  })).digest('hex');

export const parseCuentaMoneyCents = (value) => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!/^(0|[1-9]\d{0,13})(?:\.(\d{1,2}))?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2));
};

export const formatCuentaMoney = (cents) => {
  const amount = BigInt(cents);
  const sign = amount < 0n ? '-' : '';
  const absolute = amount < 0n ? -amount : amount;
  return `${sign}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
};

export const reserveCuentaOperation = async (client, {
  idSucursal, idUsuario, idSesionCaja, operacion, idempotencyKey, requestHash, idCuentaAbierta = null
}) => {
  const inserted = await client.query(
    `INSERT INTO public.cuentas_abiertas_operaciones
       (id_sucursal, id_usuario, id_sesion_caja_origen, operacion, idempotency_key,
        request_hash, id_cuenta_abierta)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id_operacion`,
    [idSucursal, idUsuario, idSesionCaja, operacion, idempotencyKey, requestHash, idCuentaAbierta]
  );
  if (inserted.rowCount) return { reserved: true, idOperacion: inserted.rows[0].id_operacion };

  const previous = await client.query(
    `SELECT id_operacion, id_sucursal, id_usuario, id_sesion_caja_origen,
            operacion, request_hash, id_cuenta_abierta, status, http_status, response_body
       FROM public.cuentas_abiertas_operaciones
      WHERE idempotency_key = $1
      FOR UPDATE`,
    [idempotencyKey]
  );
  const row = previous.rows[0];
  if (!row || Number(row.id_sucursal) !== Number(idSucursal) || Number(row.id_usuario) !== Number(idUsuario)
    || row.operacion !== operacion || Number(row.id_sesion_caja_origen) !== Number(idSesionCaja)
    || (operacion !== 'ABRIR' && Number(row.id_cuenta_abierta || 0) !== Number(idCuentaAbierta || 0))
    || String(row.request_hash).trim() !== requestHash) {
    return { conflict: true };
  }
  if (row.status === 'SUCCESS') {
    return { replay: true, httpStatus: Number(row.http_status), responseBody: row.response_body };
  }
  return { processing: true };
};

export const completeCuentaOperation = async (client, { idOperacion, idCuentaAbierta, idPedido = null, idFactura = null, httpStatus, responseBody }) => {
  const result = await client.query(
    `UPDATE public.cuentas_abiertas_operaciones
        SET status = 'SUCCESS', http_status = $2, response_body = $3::jsonb,
            id_cuenta_abierta = $4, id_pedido = $5, id_factura = $6
      WHERE id_operacion = $1 AND status = 'IN_PROGRESS'`,
    [idOperacion, httpStatus, JSON.stringify(responseBody), idCuentaAbierta, idPedido, idFactura]
  );
  if (result.rowCount !== 1) throw new Error('CUENTA_OPERATION_COMPLETION_FAILED');
};

export const readCuentaTotals = async (client, idCuentaAbierta) => {
  const result = await client.query(
    `SELECT COUNT(*)::int AS pedidos_count,
            COALESCE(SUM(ppc.monto_total), 0)::text AS total,
            COALESCE(SUM(ppc.monto_pagado), 0)::text AS monto_pagado,
            COALESCE(SUM(ppc.monto_pendiente), 0)::text AS monto_pendiente
       FROM public.pedidos p
       INNER JOIN public.pedidos_pago_control ppc ON ppc.id_pedido = p.id_pedido
      WHERE p.id_cuenta_abierta = $1`,
    [idCuentaAbierta]
  );
  return result.rows[0];
};
