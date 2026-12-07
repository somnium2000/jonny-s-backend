import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertPedidoEligibleForReversion,
  resolveCancelledEstadoPedidoIdOrThrow
} from '../../routers/ventas/services/ventasReversionEligibilityService.js';

const makeClient = (handlers) => ({
  async query(sql, params) {
    for (const [pattern, handler] of handlers) {
      if (pattern.test(sql)) return handler(params);
    }
    throw new Error(`Consulta no simulada: ${sql}`);
  }
});

const pedidoRow = (estado_descripcion, en_preparacion_at = null) => ({
  rowCount: 1,
  rows: [{ id_pedido: 254, en_preparacion_at, estado_descripcion }]
});

describe('assertPedidoEligibleForReversion', () => {
  it('13) PENDIENTE y sin preparacion -> permitido', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('Pendiente')]]);
    const result = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(result.estado, 'PENDIENTE');
  });

  it('14) EN_COCINA y sin preparacion -> permitido', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('En cocina')]]);
    const result = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(result.estado, 'EN_COCINA');
  });

  it('15) EN_PREPARACION informa preparacion iniciada para la politica de inventario', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('En preparacion')]]);
    const context = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(context.estado, 'EN_PREPARACION');
    assert.equal(context.preparacion_iniciada, true);
  });

  it('16) en_preparacion_at conserva evidencia aunque el texto diga EN_COCINA', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('En cocina', new Date())]]);
    const context = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(context.estado, 'EN_COCINA');
    assert.equal(context.preparacion_iniciada, true);
  });

  it('LISTO_PARA_ENTREGA queda en contexto, sin cancelar la reversión financiera', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('Listo para entrega')]]);
    const context = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(context.estado, 'LISTO_PARA_ENTREGA');
    assert.equal(context.preparacion_iniciada, true);
  });

  it('COMPLETADO conserva el origen operativo de la reversión', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('Completado')]]);
    const context = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(context.estado, 'COMPLETADO');
    assert.equal(context.preparacion_iniciada, true);
  });

  it('NO_ENTREGADO conserva el origen operativo de la reversión', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('No entregado')]]);
    const context = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(context.estado, 'NO_ENTREGADO');
    assert.equal(context.preparacion_iniciada, true);
  });

  it('CANCELADO se informa y no se confunde con una cuenta abierta', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('Cancelado')]]);
    const context = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(context.estado, 'CANCELADO');
    assert.equal(context.preparacion_iniciada, false);
  });

  it('estado no reconocido conserva incertidumbre para la política posterior', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => pedidoRow('Estado inventado xyz')]]);
    const context = await assertPedidoEligibleForReversion({ client, idPedido: 254 });
    assert.equal(context.estado, 'DESCONOCIDO');
    assert.equal(context.preparacion_iniciada, false);
  });

  it('17) venta directa (sin id_pedido) -> permitido, no inventa estado de Cocina', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => { throw new Error('no deberia consultar pedidos'); }]]);
    const result = await assertPedidoEligibleForReversion({ client, idPedido: null });
    assert.equal(result, null);
  });

  it('venta directa con idPedido=0 -> permitido sin consultar', async () => {
    const client = makeClient([[/FROM public\.pedidos/, () => { throw new Error('no deberia consultar pedidos'); }]]);
    const result = await assertPedidoEligibleForReversion({ client, idPedido: 0 });
    assert.equal(result, null);
  });
});

describe('resolveCancelledEstadoPedidoIdOrThrow', () => {
  it('resuelve el id de CANCELADO por codigo cuando el catalogo existe', async () => {
    const client = makeClient([
      [/SELECT id_estado_pedido, descripcion FROM estados_pedido/, () => ({
        rowCount: 3,
        rows: [
          { id_estado_pedido: 1, descripcion: 'Pendiente' },
          { id_estado_pedido: 2, descripcion: 'En cocina' },
          { id_estado_pedido: 9, descripcion: 'Cancelado' }
        ]
      })]
    ]);
    const id = await resolveCancelledEstadoPedidoIdOrThrow(client);
    assert.equal(id, 9);
  });

  it('45) catalogo CANCELADO ausente -> VENTAS_REVERSION_ESTADO_CANCELADO_NO_CONFIGURADO, sin fallback a PENDIENTE', async () => {
    const client = makeClient([
      [/SELECT id_estado_pedido, descripcion FROM estados_pedido/, () => ({
        rowCount: 2,
        rows: [
          { id_estado_pedido: 1, descripcion: 'Pendiente' },
          { id_estado_pedido: 2, descripcion: 'En cocina' }
        ]
      })]
    ]);
    await assert.rejects(
      resolveCancelledEstadoPedidoIdOrThrow(client),
      (err) => {
        assert.equal(err.httpStatus, 409);
        assert.equal(err.code, 'VENTAS_REVERSION_ESTADO_CANCELADO_NO_CONFIGURADO');
        // Confirma que NUNCA cae de vuelta al id de PENDIENTE (1).
        assert.notEqual(err.code, 'PENDIENTE');
        return true;
      }
    );
  });
});
