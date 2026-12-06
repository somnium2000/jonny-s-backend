import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import pool from '../../../config/db-connection.js';
import {
  getVentasResumen, getVentasMetodosPago, getVentasDescuentos, getVentasItems
} from '../../reportes.js';

test('reportes de cuenta usan factura/cobro y no duplican productos al agregar recetas', async () => {
  const statements = [];
  const fixtures = [
    [{ id_factura: 700, fecha: '2026-12-06', id_sucursal: 1, id_usuario: 2,
      id_caja: 1, estado_pedido: 'CUENTA_CERRADA', subtotal: '20.00', descuentos: '0.00',
      impuestos: '0.00', total_neto: '20.00' }],
    [{ id_factura: 700, fecha: '2026-12-06', id_sucursal: 1, id_usuario: 2,
      id_caja: 1, id_sesion_caja: 3, estado_pedido: 'CUENTA_CERRADA', id_metodo_pago: 1,
      metodo_pago_codigo: 'EFECTIVO', metodo_pago_nombre: 'Efectivo', monto: '20.00' }],
    [{ id_factura: 700, id_pedido: 901, fecha: '2026-12-06', sucursal: 'Centro', caja: 'Caja',
      usuario: 'Cajero', cliente: 'Cliente', id_tipo_descuento: 1,
      tipo_descuento: 'Promoción', nombre_descuento: 'Promoción', item: 'Receta',
      subtotal_linea: '8.00', descuento: '1.00', total_linea: '7.00', estado: 'CUENTA_CERRADA' }],
    [
      { id_factura: 700, id_pedido: 900, fecha: '2026-12-06', sucursal: 'Centro', caja: 'Caja',
        usuario: 'Cajero', estado: 'CUENTA_CERRADA', tipo_item: 'PRODUCTO', id_item: 1,
        nombre_item: 'Producto', categoria: 'Bebidas', cantidad: '1', precio_unitario: '12.00',
        subtotal: '12.00', descuento: '0.00', total: '12.00' },
      { id_factura: 700, id_pedido: 901, fecha: '2026-12-06', sucursal: 'Centro', caja: 'Caja',
        usuario: 'Cajero', estado: 'CUENTA_CERRADA', tipo_item: 'RECETA', id_item: 2,
        nombre_item: 'Receta', categoria: null, cantidad: '1', precio_unitario: '8.00',
        subtotal: '8.00', descuento: '0.00', total: '8.00' }
    ]
  ];
  const sqlMock = mock.method(pool, 'query', async (sql) => {
    if (String(sql).includes('FROM public.usuarios u')) return { rows: [{ id_sucursal: 1 }] };
    statements.push(String(sql));
    return { rows: fixtures.shift() || [] };
  });
  const req = { user: { id_usuario: 2 }, __isSuperAdmin: true,
    __accessContext: { idUsuario: 2, isSuperAdmin: true, permissions: new Set() } };
  const call = async (handler) => {
    let payload;
    await handler(req, { json(value) { payload = value; return value; } }, {}, {});
    return payload;
  };
  try {
    const summary = await call(getVentasResumen);
    const methods = await call(getVentasMetodosPago);
    const discounts = await call(getVentasDescuentos);
    const items = await call(getVentasItems);
    assert.equal(summary.data.kpis.cantidad_ventas, 1);
    assert.equal(summary.data.kpis.total_ventas, 20);
    assert.equal(methods.data.kpis.total_ventas, 1);
    assert.equal(discounts.data.detalle[0].pedido, 901);
    assert.equal(items.data.kpis.ventas, 1);
    assert.equal(items.data.kpis.lineas, 2);
    assert.equal(items.data.kpis.total_vendido, 20);
    assert.deepEqual(items.data.detalle.map((row) => row.tipo_item), ['PRODUCTO', 'RECETA']);
    assert.match(statements[0], /f\.id_cuenta_abierta IS NOT NULL THEN f\.fecha_hora_facturacion/);
    assert.match(statements[1], /f\.id_cuenta_abierta IS NOT NULL THEN fc\.fecha_cobro/);
    assert.match(statements[1], /fc\.id_usuario_ejecutor/);
    assert.match(statements[1], /fc\.id_sesion_caja/);
    assert.match(statements[2], /p\.id_pedido = COALESCE\(df\.id_pedido, f\.id_pedido\)/);
    assert.match(statements[3], /f\.id_cuenta_abierta IS NULL OR dp\.id_receta IS NOT NULL/);
    assert.match(statements[3], /p\.id_cuenta_abierta = f\.id_cuenta_abierta/);
  } finally {
    sqlMock.mock.restore();
  }
});
