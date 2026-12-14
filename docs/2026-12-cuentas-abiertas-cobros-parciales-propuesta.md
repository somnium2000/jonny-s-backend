# Propuesta: cobros parciales de cuentas abiertas

## Estado actual verificado

- Una cuenta abierta agrupa pedidos pendientes. El cierre bloquea cuenta y pedidos, exige que cada pedido siga íntegramente pendiente, crea una factura consolidada y marca todos los pedidos pagados en una transacción.
- `pagos_divididos` permite varios importes y métodos en ese cierre, pero exige sumar exactamente el saldo. Es una división de medios de pago, no una asignación de artículos ni un cobro en momentos distintos.
- La venta directa puede dividir líneas en `ventas_cuenta_divisiones`. Las rutas de pago individual de pedidos asociados a cuenta están bloqueadas. No se debe reutilizar esa ruta para sortear el cierre consolidado.

## Modelo propuesto antes de migrar

1. Añadir un libro inmutable de pagos de cuenta (`cuentas_abiertas_cobros`): cuenta, sucursal, sesión y ejecutor, importe aplicado en centavos, método, referencia saneada, efectivo recibido, cambio, estado confirmado/revertido, clave idempotente y marca temporal. Prohibir importe cero o negativo y superar el saldo bajo bloqueo de cuenta. Cada confirmación aumenta `cuentas_abiertas.version` y registra historial.
2. Añadir asignaciones de consumo a persona (`cuentas_abiertas_divisiones` y `cuentas_abiertas_division_items`) cuando se requiera dividir por artículos. Cada línea de `detalle_pedido` se asigna una sola vez. Si una cantidad debe repartirse, definir unidades y prorrateo exacto de descuento, ISV y extras desde el snapshot histórico, con residuo de centavos asignado determinísticamente. La división por importe puede existir sin asignaciones de artículos.
3. Calcular `saldo = suma de pedidos válidos − cobros confirmados + reversiones aplicables`, siempre en centavos y dentro de la misma transacción de escritura. Mostrar total, pagado y pendiente por cuenta y, si hay asignación, por persona. Permitir agregar consumo después de un pago parcial solo con versión vigente; el nuevo consumo aumenta saldo sin alterar pagos anteriores.
4. Cada cobro parcial usa permiso, alcance de sucursal, caja abierta bloqueada y clave idempotente propia. Un reintento con la misma clave devuelve el mismo resultado; un cuerpo diferente falla. Los cobros concurrentes compiten por el bloqueo de cuenta. Un resultado incierto se recupera con la clave original.
5. La cuenta se cierra únicamente cuando el saldo calculado llega exactamente a cero y no hay operaciones inciertas. El cierre debe ser idempotente y verificar nuevamente pedidos, pagos, factura e inventario histórico.

## Decisión fiscal necesaria

Antes de migrar hay que decidir con facturación cómo documentar cada pago parcial: comprobante fiscal por pago, anticipo documentado y factura final, u otro contrato aprobado. La unicidad actual de `facturas.id_cuenta_abierta` y los vínculos de `pedidos_pago_control` con una factura presuponen el cierre único. Esa decisión determina las FKs, la reversión y cuándo se reconocen ventas, impuestos, descuentos y fidelización. No se debe emitir una factura final con saldo pendiente ni registrar cobros parciales como ingresos sin su documento correspondiente.

## Compatibilidad y puertas de validación

- Caja y reportes deben sumar cobros confirmados por método y sesión sin duplicar factura ni ingresos; la reversión debe referenciar el cobro/documento exacto y restaurar saldo de forma trazable.
- Inventario se descuenta al confirmar el consumo, sin nuevo movimiento al cobrar. Extras, complementos, descuentos y snapshots fiscales conservan su origen por pedido y línea.
- Fidelización y cupones se acumulan una sola vez sobre importes elegibles, conforme a la política fiscal elegida; un reintento o reversión no duplica puntos.
- Probar PostgreSQL real con cobros concurrentes, adición frente a cobro, recuperación de respuesta incierta, cambio de caja, reversión, redondeos y cierre exacto. Después validar ticket/PDF, caja, reportes y recorridos autenticados en QA.

Esta propuesta no incluye migración ni habilita cobros parciales en la interfaz actual.
