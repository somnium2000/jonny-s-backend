import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveFacturaPedidoContexts } from '../services/ventasReversionEligibilityService.js';
import { resolveReversionInventoryPolicies } from '../services/ventasReversionInventoryPolicyService.js';

test('reversion de cuenta usa el estado operativo del pedido origen de cada linea', async () => {
  const client = { async query(sql, params) {
    const text = String(sql);
    if (text.includes('FROM public.pedidos\n      WHERE id_pedido=ANY')) {
      return { rowCount: 2, rows: [
        { id_pedido: 10, id_cuenta_abierta: 100, id_sucursal: 1 },
        { id_pedido: 11, id_cuenta_abierta: 100, id_sucursal: 1 }
      ] };
    }
    if (text.includes('FROM public.pedidos p')) {
      return { rowCount: 1, rows: [{ id_pedido: params[0], en_preparacion_at: null,
        estado_descripcion: params[0] === 10 ? 'EN_PREPARACION' : 'PENDIENTE' }] };
    }
    if (text.includes('FROM public.movimientos_inventario')) return { rowCount: 0, rows: [] };
    throw new Error(`SQL inesperado: ${text.slice(0, 100)}`);
  } };
  const factura = { id_cuenta_abierta: 100, id_sucursal: 1 };
  const lines = [{ id_pedido_origen: 10 }, { id_pedido_origen: 11 }];
  const contexts = await resolveFacturaPedidoContexts({ client,factura,lines,forUpdate:false });
  assert.equal(contexts.get(10).preparacion_iniciada, true);
  assert.equal(contexts.get(11).preparacion_iniciada, false);
  const recipeLine = (idPedido, idDetalle) => ({ id_pedido_origen:idPedido,
    id_detalle_pedido:idDetalle,tipo_item:'RECETA',id_receta:12,requiereTrazabilidad:true });
  const prepared = await resolveReversionInventoryPolicies({ client,
    lines:[recipeLine(10,101)],pedidoContextsById:contexts,forUpdate:false });
  assert.equal(prepared[0].devuelve_inventario,false);
  assert.equal(prepared[0].motivo_no_devolucion,'PREPARACION_INICIADA');
  await assert.rejects(resolveReversionInventoryPolicies({ client,
    lines:[recipeLine(11,102)],pedidoContextsById:contexts,forUpdate:false }),
    { code:'VENTAS_REVERSION_INVENTARIO_TRACE_REQUIRED' });
  await assert.rejects(resolveFacturaPedidoContexts({ client,factura,
    lines:[{ id_pedido_origen:null }],forUpdate:false }),
    { code:'VENTAS_REVERSION_CUENTA_ORIGEN_INCOMPLETO' });
});
