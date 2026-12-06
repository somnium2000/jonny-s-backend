# Cuentas abiertas de consumo local — contrato v1

**Estado:** diseño para implementar después del bloque 1; no hay rutas ni migración activas. Alcance: una cuenta agrupadora, varios pedidos independientes y una factura/cobro consolidado al cerrar. No reutilizar `ventas_cuenta_divisiones` ni un pedido como cabecera de la cuenta.

## Base comprobada y decisiones

- `POST /ventas/pedidos-pendientes` crea un pedido con líneas propias, control de pago e idempotencia; su ruteo operativo e inventario ya se procesan por pedido. Cada adición debe crear **solo un pedido nuevo**. Ni el frontend ni el backend deben reenviar líneas históricas al crear ese pedido.
- `POST /ventas/pedidos/:id/registrar-pago` cobra un `id_pedido`; no sirve para cerrar una cuenta de varios pedidos. `GET /ventas/idempotency-result` solo admite las operaciones financieras actuales. El cierre requiere operación y recuperación propias.
- `facturas.id_pedido` puede ser nulo; `detalle_facturas.id_pedido`, `id_detalle_pedido` y `detalle_facturas_origen` permiten conservar el origen de cada línea. Las lecturas, ticket y reversión actuales usan `facturas.id_pedido` para distinguir un pedido de una venta directa: una factura de cuenta necesita un discriminador explícito.
- Moneda: HNL. Los importes viajan como cadenas decimales de dos posiciones; PostgreSQL usa `numeric`. El servidor recalcula subtotal, descuentos, impuestos, extras y total desde los pedidos persistidos, nunca desde totales enviados por el cliente.

## Modelo y migración propuesta (sin ejecutar)

| Objeto | Campos y reglas principales |
| --- | --- |
| `cuentas_abiertas` | `id_cuenta_abierta` PK; `id_sucursal` obligatorio; `id_cliente` y `referencia` opcionales; `estado` `ABIERTA`/`CERRADA`; `version` bigint creciente; usuario/fechas de apertura y cierre. Los totales abiertos se calculan de pedidos vigentes; `total_cierre numeric(14,2)` es la instantánea final. La factura se obtiene por la FK única de `facturas`. Índice de listado `(id_sucursal, estado, fecha_apertura)`. |
| `pedidos` | `id_cuenta_abierta` FK nula para preservar pedidos existentes; índice `(id_cuenta_abierta, id_pedido)`. Un pedido pertenece a una sola cuenta y debe tener la misma sucursal, protegida por FK compuesta o restricción equivalente además de validación de servicio. |
| `facturas` | `id_cuenta_abierta` FK nula y única; para la factura consolidada `id_pedido = NULL`. Restricción que impida que una factura tenga ambos orígenes. Una cuenta cerrada tiene exactamente una factura. |
| `cuentas_abiertas_operaciones` | `operacion` (`ABRIR`, `AGREGAR`, `COBRAR`), `id_sucursal`, `id_usuario`, `id_sesion_caja`, `idempotency_key`, hash canónico del payload, referencias de cuenta/pedido/factura, código HTTP y respuesta persistida; unicidad `(id_sucursal, id_usuario, operacion, idempotency_key)`. Registrar éxito en la misma transacción de negocio. |
| `cuentas_abiertas_historial` | Evento de apertura, adición, cierre o corrección; cuenta, pedido/factura opcionales, actor, fecha y metadatos permitidos. Índice `(id_cuenta_abierta, fecha, id_evento)`. No guardar secretos, tarjetas ni payloads completos. |

La migración de un bloque posterior debe verificar tipos, claves y restricciones reales de QA antes de crear estas columnas/tablas; añadir FKs e índices, comprobar permisos/RLS del esquema expuesto y dejar sin acceso directo del navegador a escrituras financieras. Es aditiva para registros antiguos. Su reversión solo es segura antes de existir cuentas; después requiere conservar historial y trazabilidad. No se ejecuta SQL en este bloque.

## API propuesta

Todas las rutas son privadas bajo el middleware vigente de autenticación, sesión activa y CSRF. `VENTAS_VER` permite listar/consultar/precuenta; `VENTAS_CREAR` permite abrir/agregar/cobrar. Aplicar `resolveRequestUserSucursalScope` en cada ruta; el `id_sucursal` del cliente no amplía el alcance. Para escrituras, usar la sesión de caja activa/autorizada de la misma sucursal; para el cobro, registrar la sesión vigente validada y bloquearla con las protecciones financieras existentes. Mantener los permisos específicos de descuentos y complementos cuando aparecen en `items`.

`items` usa el contrato vigente de `POST /ventas/pedidos-pendientes` (productos, recetas, extras, complementos, salsas, cantidades, observaciones y descuentos). En apertura/adición el arreglo contiene **solo consumo nuevo**. `Idempotency-Key` es obligatorio en cada POST y no se reutiliza para otra acción o payload. `version` es la revisión obtenida en el último GET o respuesta de escritura.

| Ruta | Solicitud mínima | Respuesta de éxito |
| --- | --- | --- |
| `POST /ventas/cuentas-abiertas` | `Idempotency-Key`; `{ "id_sucursal": 7, "id_sesion_caja": 19, "id_cliente": 42, "referencia": "Mesa 4", "items": [{ "id_receta": 12, "cantidad": 1 }] }` | `201 { "id_cuenta_abierta": 301, "estado": "ABIERTA", "version": 1, "id_pedido": 9001, "total": "250.00" }` |
| `GET /ventas/cuentas-abiertas?id_sucursal=7&estado=ABIERTA&page=1` | Filtros y paginación acotados a sucursal autorizada | `200 { "items": [{ "id_cuenta_abierta": 301, "referencia": "Mesa 4", "total": "250.00", "version": 1 }], "page": 1, "total": 1 }` |
| `GET /ventas/cuentas-abiertas/301` | Identidad de cuenta | `200 { "id_cuenta_abierta": 301, "estado": "ABIERTA", "version": 1, "id_sucursal": 7, "id_cliente": 42, "referencia": "Mesa 4", "total": "250.00", "consumos": [{ "id_pedido": 9001, "total": "250.00", "estado_pago": "PENDIENTE" }], "historial": [{ "evento": "APERTURA", "id_pedido": 9001 }] }` |
| `POST /ventas/cuentas-abiertas/301/consumos` | `Idempotency-Key`; `{ "version": 1, "id_sesion_caja": 19, "items": [{ "id_producto": 32, "cantidad": 1 }] }` | `201 { "id_cuenta_abierta": 301, "version": 2, "id_pedido": 9002, "total": "320.00" }` |
| `GET /ventas/cuentas-abiertas/301/precuenta` | Cuenta abierta y sucursal autorizada | `200 { "id_cuenta_abierta": 301, "version": 2, "pedidos": [9001, 9002], "subtotal": "320.00", "descuentos": "0.00", "impuestos": "0.00", "total": "320.00", "leyenda": "Precuenta no fiscal" }` |
| `POST /ventas/cuentas-abiertas/301/cobrar` | `Idempotency-Key`; `{ "version": 2, "id_sesion_caja": 19, "cobros": [{ "id_metodo_pago": 1, "monto": "320.00" }] }` | `200 { "id_cuenta_abierta": 301, "estado": "CERRADA", "version": 3, "id_factura": 7001, "codigo_venta": "VTA-...", "total": "320.00", "saldo": "0.00", "id_sesion_caja": 19 }` |
| `GET /ventas/cuentas-abiertas/idempotency-result?operacion=COBRAR&id_sucursal=7` | `Idempotency-Key` en header; misma identidad y sucursal que la escritura | `200 { "status": "SUCCESS", "response_body": { "id_cuenta_abierta": 301, "id_factura": 7001, "estado": "CERRADA" } }` o `202 { "status": "RETRY_SAME_KEY" }` si aún no hay resultado durable. |

La apertura requiere un primer consumo no vacío. Crear cuenta, primer pedido, control de pago, movimiento de inventario, historial y resultado idempotente en **una** transacción; si falla cualquier paso, no queda una cuenta vacía. La adición repite las validaciones/ruteo vigentes de pedido pendiente para un nuevo `id_pedido` y conserva la comanda de ese pedido; nunca reimprime ni reenvía consumo anterior.

## Concurrencia, cobro y recuperación

1. Antes de comparar `version`, reservar la clave única dentro de la transacción; una inserción concurrente con la misma clave espera el resultado previo. Repetir exactamente la misma solicitud devuelve la respuesta guardada (`idempotent_replay: true`). Misma clave con otro cuerpo: `409 IDEMPOTENCY_KEY_REUSED`.
2. Abrir/adicionar/cerrar usa una transacción PostgreSQL. Adicionar y cerrar bloquean `cuentas_abiertas` con `FOR UPDATE`, luego los pedidos en orden de ID. Si la cuenta ya cerró o la revisión no coincide: `409 CUENTA_VERSION_CONFLICT`/`CUENTA_CERRADA`, con versión/estado actuales. Bloquear también la sesión financiera antes del cobro.
3. Cerrar valida todos los pedidos activos de esa cuenta y sucursal: pago pendiente, sin factura/cobro previo ni división incompatible; calcula saldos y líneas desde datos persistidos. La suma de métodos debe igualar el total exacto; no hay pago parcial en v1. Si no cuadra: `422 CUENTA_TOTAL_NO_CUADRA`.
4. En **un** `BEGIN/COMMIT`: crear una sola factura fiscal de cuenta, detalles y extras con origen por `id_pedido`/`id_detalle_pedido`, cobros asociados a la sesión vigente, actualizar los controles/saldos de todos los pedidos, marcar cuenta `CERRADA`, incrementar versión, guardar historial y respuesta idempotente. Si falla, `ROLLBACK` de todo. No cerrar mediante un bucle de cobros individuales desde frontend.
5. Si se pierde la respuesta del POST, el cliente consulta la operación con la **misma clave**. La lectura requiere autenticación y alcance de actor/sucursal, pero no una sesión de caja aún abierta. `SUCCESS` devuelve factura/cobro durables. `RETRY_SAME_KEY` significa ausencia visible o transacción aún en curso, no fracaso definitivo: reintentar solo con la misma clave; la unicidad y el bloqueo serializan la repetición. Nunca generar otra clave ni otra venta hasta conciliar. Errores de validación: `400`; sesión web inválida: `401`; sin permiso/sucursal: `403`; cuenta ajena: `404`; conflicto de revisión/clave/estado o caja no válida: `409`; importe inválido: `422`; dependencia indisponible: `503`. Respuestas controladas, sin SQL interno.

## Lecturas y efectos a adaptar antes de habilitar el cierre

- **Detalle, ticket e impresión:** identificar `facturas.id_cuenta_abierta` antes de interpretar `id_pedido NULL` como venta directa; mostrar cuenta, todos los pedidos, totales y pagos. La precuenta debe quedar marcada no fiscal. Ticket fiscal único tras commit; comandas por pedido nuevo y solo sus líneas activas.
- **Ventas, caja y reportes:** contar una factura y sus cobros una sola vez en historial, cierre y arqueo por método. La cuenta abierta no es ingreso cobrado. Mantener trazabilidad de cada pedido y de la sesión donde se cobró, aunque los consumos nacieran en otras sesiones.
- **Reversiones:** extender el servicio que hoy parte de `facturas.id_pedido` para resolver cada línea por su origen, ajustar saldos/estados e inventario de los pedidos afectados y registrar la reversión en la caja actual según las reglas vigentes; no reabrir ni alterar cierres históricos automáticamente.
- **Fidelización y descuentos:** otorgar/revertir puntos sobre la factura consolidada elegible una sola vez; no por cada pedido. Conservar descuentos validados en sus líneas de origen y evitar duplicar canjes/cupones.
- **Frontend:** agregar estado de cuenta, revisión e Idempotency-Key persistida por operación; enviar solo el carrito nuevo en adiciones; mostrar precuenta y recuperación antes de permitir otro cobro. Mantener `cuenta_dividida` como recorrido distinto.

**Dependencias de implementación:** migración aditiva revisada en QA; extracción de la escritura de pedido pendiente para compartir transacción sin perder inventario/ruteo; servicio de cierre consolidado; extensión de lecturas, ticket, impresión, reportes, reversiones y fidelización; pruebas de concurrencia real, reintento incierto y regresión de pedidos/cuenta dividida. Ninguna parte de este contrato habilita por sí sola el cobro de cuentas en QA.
