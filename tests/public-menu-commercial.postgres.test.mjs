import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test, { mock } from 'node:test';
import express from 'express';
import pg from 'pg';

const database = 'lnd04e10_synthetic';
const user = 'lnd03e_owner';
const port = Number(process.env.LND04E10_PG_PORT);
const password = process.env.LND04E10_PG_PASSWORD;
const auth = { idCliente: 1, idUsuario: 10 };
const contact = { nombre: 'Cliente sintético', telefono: '12345678', correo: 'cliente@prueba.invalid' };
const product = (cantidad) => ({ id_detalle_menu: 7, cantidad });

const schema = `
  CREATE TABLE sucursales (id_sucursal int PRIMARY KEY, nombre_sucursal text, estado bool);
  CREATE TABLE almacenes (id_almacen int PRIMARY KEY, id_sucursal int, estado bool);
  CREATE TABLE menu (id_menu int PRIMARY KEY, descripcion text, activo bool);
  CREATE FUNCTION fn_resolver_menu_publicado(branch int)
  RETURNS TABLE (id_menu_vigente int,id_sucursal int,id_menu int,nombre_menu text,tipo_publicacion text,
    es_default bool,fecha_inicio date,fecha_fin date,prioridad int)
  LANGUAGE SQL STABLE AS $$
    SELECT 1, branch, m.id_menu, m.descripcion, 'DEFAULT'::text, true, NULL::date,NULL::date,1
    FROM menu m WHERE m.activo AND branch = 1
  $$;
  CREATE TABLE productos (id_producto int PRIMARY KEY,nombre_producto text,descripcion_producto text,precio numeric,
    estado bool,id_tipo_departamento int,id_categoria_producto int,cantidad numeric,stock_minimo numeric,id_almacen int);
  CREATE TABLE productos_almacenes (id_producto int,id_almacen int,cantidad numeric,stock_minimo numeric,estado bool,fecha_actualizacion timestamp);
  CREATE TABLE productos_mapeo_maestro (id_producto_legacy int,id_producto_maestro int,id_almacen_origen int);
  CREATE TABLE categorias_productos (id_categoria_producto int,nombre_categoria text);
  CREATE TABLE tipo_departamento (id_tipo_departamento int,nombre_departamento text);
  CREATE TABLE archivos (id_archivo int, url_publica text, estado bool);
  CREATE TABLE recetas (id_receta int PRIMARY KEY,nombre_receta text,descripcion text,precio numeric,
    estado bool,id_tipo_departamento int,id_archivo int);
  CREATE TABLE detalle_menu (id_detalle_menu int PRIMARY KEY,id_menu int,id_producto int,id_receta int,
    orden int,precio_publico numeric,visible bool,estado bool);
  CREATE TABLE menu_publicacion_reglas (nombre_publico text,tipo_item text,id_categoria_producto int,
    id_tipo_departamento int,estado bool);
  CREATE TABLE menu_receta_almacenes (id_receta int,id_almacen int,estado bool);
  CREATE TABLE insumos (id_insumo int PRIMARY KEY,nombre_insumo text,id_unidad_medida int,estado bool,
    cantidad numeric,stock_minimo numeric,id_almacen int);
  CREATE TABLE insumos_almacenes (id_insumo int,id_almacen int,cantidad numeric,stock_minimo numeric,estado bool,fecha_actualizacion timestamp);
  CREATE TABLE insumos_mapeo_maestro (id_insumo_legacy int,id_insumo_maestro int,id_almacen_origen int,estado_migracion text);
  CREATE TABLE unidades_medida (id_unidad_medida int PRIMARY KEY, nombre text, simbolo text);
  CREATE TABLE insumo_presentaciones (id_presentacion int,id_insumo int,cantidad_presentacion numeric,
    id_unidad_presentacion int,cantidad_base numeric,id_unidad_base int,estado bool,uso_receta bool);
  CREATE TABLE detalle_recetas (id_receta int,id_insumo int,cant numeric,estado bool);
  CREATE TABLE menu_extras (id_extra int PRIMARY KEY,codigo text,nombre text,precio_adicional numeric,
    estado bool,orden int,id_insumo int,cant numeric,id_unidad_medida int);
  CREATE TABLE menu_extra_receta (id_extra int,id_receta int,estado bool,orden int);
  CREATE TABLE menu_extra_almacenes (id_extra int,id_almacen int,estado bool);
  CREATE TABLE salsas (id_salsa int PRIMARY KEY,nombre text,estado bool,id_insumo int,cantidad_porcion numeric,
    id_unidad_consumo int,nivel_picante int,orden int);
  CREATE TABLE salsa_sucursales (id_salsa int,id_sucursal int,estado bool,publicada bool);
  CREATE TABLE receta_salsa (id_receta int,id_salsa int,estado bool);
  CREATE TABLE reglas_salsas_receta (id_regla int,id_receta int,min_unidades int,max_unidades int,salsas_requeridas int,estado bool);
  CREATE TABLE estados_pedido (id_estado_pedido int PRIMARY KEY,descripcion text);
  CREATE TABLE cat_pedidos_canales (id_canal_pedido int,codigo text,estado bool);
  CREATE TABLE cat_pedidos_modalidades_entrega (id_modalidad_entrega int,codigo text,estado bool);
  CREATE TABLE cat_pedidos_estados_pago (id_estado_pago_pedido int PRIMARY KEY,codigo text,estado bool);
  CREATE TABLE cat_delivery_estados (id_estado_delivery int,codigo text,estado bool);
  CREATE TABLE pedidos (id_pedido serial PRIMARY KEY,fecha_hora_pedido timestamp,validacion_pago_vence_at timestamp,
    cancelado_por_timeout_at timestamp,visible_en_cocina_at timestamp,descripcion_pedido text,descripcion_envio text,sub_total numeric,isv numeric,total numeric,
    id_estado_pedido int,id_sucursal int,id_cliente int,id_usuario int,origen_pedido text,estado_pago text,tipo_entrega text,
    canal text,pago_confirmado_at timestamp,id_usuario_pago_confirmado int);
  CREATE TABLE pedidos_contacto (id_pedido_contacto serial PRIMARY KEY,id_pedido int REFERENCES pedidos,
    nombre_contacto text,telefono_contacto text,telefono_normalizado text,correo text);
  CREATE TABLE pedidos_contexto (id_pedido_contexto serial PRIMARY KEY,id_pedido int REFERENCES pedidos,
    id_canal_pedido int,id_modalidad_entrega int,observacion_contexto text);
  CREATE TABLE pedidos_pago_control (id_pedido_pago_control serial PRIMARY KEY,id_pedido int REFERENCES pedidos,
    id_estado_pago_pedido int,monto_total numeric,monto_pagado numeric,monto_pendiente numeric,observacion_pago text,
    fecha_pago_confirmado timestamp,id_sesion_caja_pago bigint,id_usuario_confirma_pago int,id_factura int,fecha_actualizacion timestamp);
  CREATE TABLE pedidos_delivery (id_pedido int PRIMARY KEY REFERENCES pedidos,id_pedido_delivery serial,id_estado_delivery int,costo_envio numeric,
    nombre_receptor text,telefono_receptor text,direccion_entrega text,referencia_entrega text,observacion_delivery text);
  CREATE TABLE detalle_pedido (id_detalle_pedido serial PRIMARY KEY,id_pedido int REFERENCES pedidos,id_producto int,id_receta int,
    id_descuento int,sub_total_pedido numeric,total_pedido numeric,estado bool,cantidad int,observacion text,configuracion_menu jsonb);
  CREATE TABLE detalle_pedido_extras (id_detalle_pedido_extra serial PRIMARY KEY,id_detalle_pedido int,id_extra int,
    nombre_extra_snapshot text,codigo_extra_snapshot text,cantidad numeric,precio_unitario numeric,subtotal numeric,estado bool,
    id_insumo int,cant numeric,id_unidad_medida int,origen_snapshot jsonb);
  CREATE TABLE movimientos_inventario (id_movimiento serial PRIMARY KEY,tipo text,cantidad numeric,id_almacen int,
    id_producto int,id_insumo int,id_detalle_pedido int,origen_consumo text,ref_origen text,id_ref int,
    id_pedido_trazabilidad int,id_movimiento_origen int,descripcion text,saldo_antes numeric,saldo_despues numeric);

  INSERT INTO sucursales VALUES (1,'Norte',true),(2,'Sur',true);
  INSERT INTO almacenes VALUES (10,1,true),(20,2,true);
  INSERT INTO menu VALUES (1,'Menú sintético',true);
  INSERT INTO productos VALUES (1,'Papas','',25,true,NULL,NULL,12,2,10),(101,'Papas zona 10','',25,true,NULL,NULL,12,2,10);
  INSERT INTO productos_mapeo_maestro VALUES (101,1,10);
  INSERT INTO productos_almacenes (id_producto,id_almacen,cantidad,stock_minimo,estado)
    VALUES (1,10,12,2,true),(1,20,100,0,true);
  INSERT INTO recetas VALUES (11,'6 alitas','',40.10,true,NULL,NULL),(12,'Tacos','',12.30,true,NULL,NULL);
  INSERT INTO detalle_menu VALUES (7,1,1,NULL,1,NULL,true,true),(8,1,1,NULL,2,NULL,true,true),
    (9,1,NULL,11,3,NULL,true,true),(10,1,NULL,12,4,NULL,true,true);
  INSERT INTO menu_receta_almacenes VALUES (11,10,true),(12,10,true);
  INSERT INTO unidades_medida VALUES (1,'base','b'),(2,'presentación','p');
  INSERT INTO insumos VALUES (21,'Insumo compartido',1,true,10,1,10),(121,'Insumo compartido zona 10',1,true,10,1,10);
  INSERT INTO insumos_mapeo_maestro VALUES (121,21,10,'VALIDADO');
  INSERT INTO insumos_almacenes (id_insumo,id_almacen,cantidad,stock_minimo,estado)
    VALUES (21,10,10,1,true),(21,20,100,0,true);
  INSERT INTO insumo_presentaciones VALUES (1,21,1,2,2,1,true,true);
  INSERT INTO detalle_recetas VALUES (11,21,2,true),(12,21,1.5,true);
  INSERT INTO menu_extras VALUES (61,'extra_bacon','Bacon',0.10,true,1,21,0.25,2);
  INSERT INTO menu_extra_receta VALUES (61,11,true,1);
  INSERT INTO menu_extra_almacenes VALUES (61,10,true);
  INSERT INTO salsas VALUES (31,'BBQ',true,21,1.5,1,0,1);
  INSERT INTO salsa_sucursales VALUES (31,1,true,true);
  INSERT INTO receta_salsa VALUES (11,31,true);
  INSERT INTO estados_pedido VALUES (1,'EN COCINA'),(2,'EN PREPARACION'),(3,'COMPLETADO'),
    (7,'PENDIENTE'),(9,'LISTO PARA ENTREGA'),(10,'CANCELADO');
  INSERT INTO cat_pedidos_canales VALUES (3,'MENU_PUBLICO',true);
  INSERT INTO cat_pedidos_modalidades_entrega VALUES (4,'CONSUMO_LOCAL',true),(5,'RECOGER',true),(6,'DELIVERY',true);
  INSERT INTO cat_pedidos_estados_pago VALUES (8,'PENDIENTE_PAGO',true),(18,'PENDIENTE_VALIDACION',true),
    (19,'PAGADO_CONFIRMADO',true),(31,'CANCELADO_POR_NO_PAGO',false),(32,'CANCELADO_POR_NO_PAGO',true);
  INSERT INTO cat_delivery_estados VALUES (9,'PENDIENTE',true);
`;

const salesSchema = `
  CREATE TABLE cajas (id_caja bigint PRIMARY KEY,id_sucursal int,estado bool,codigo_caja text,nombre_caja text);
  CREATE TABLE cajas_sesiones (id_sesion_caja bigint PRIMARY KEY,id_caja bigint,id_sucursal int,id_estado_sesion_caja int,
    id_usuario_responsable int,fecha_apertura timestamp DEFAULT now(),monto_apertura numeric DEFAULT 0);
  CREATE TABLE cat_cajas_sesiones_estados (id_estado_sesion_caja int,codigo text);
  CREATE TABLE cajas_sesiones_participantes (id_participacion_caja bigint,id_sesion_caja bigint,id_usuario int,
    id_rol_participacion_caja int,activo bool,fecha_inicio timestamp DEFAULT now());
  CREATE TABLE cat_cajas_roles_participacion (id_rol_participacion_caja int,codigo text);
  CREATE TABLE cajas_usuarios_autorizados (id_caja_usuario_autorizado bigint,id_caja bigint,id_sucursal int,id_usuario int,
    estado bool,puede_responsable bool,puede_auxiliar bool);
  CREATE TABLE cat_metodos_pago (id_metodo_pago int,codigo text,nombre text,afecta_efectivo bool,estado bool);
  CREATE TABLE ventas_idempotency_keys (idempotency_key text PRIMARY KEY,operation text,request_hash text,id_usuario int,id_sucursal int,
    id_sesion_caja bigint,id_pedido int,id_factura int,status text,http_status int,response_body jsonb,error_code text,updated_at timestamp);
  CREATE TABLE ventas_cuenta_divisiones (id_cuenta_division serial PRIMARY KEY,id_pedido int,orden int,estado text,
    etiqueta text,subtotal_base numeric,subtotal_extras numeric,descuento_total numeric,isv_total numeric,
    total numeric,monto_pagado numeric,monto_pendiente numeric,id_factura int,fecha_actualizacion timestamp);
  CREATE TABLE ventas_cuenta_division_items (id_cuenta_division_item serial PRIMARY KEY,id_cuenta_division int,
    id_detalle_factura int,id_detalle_pedido int,tipo_item text,id_producto int,id_receta int,nombre_item_snapshot text,
    cantidad numeric,precio_unitario numeric,subtotal_base numeric,subtotal_extras numeric,descuento_total numeric,
    isv_total numeric,total_linea numeric,extras_snapshot jsonb,complementos_snapshot jsonb,origen_snapshot jsonb);
  CREATE TABLE facturas (id_factura serial PRIMARY KEY,id_caja bigint,id_pedido int,id_sucursal int,id_usuario int,id_cliente int,
    codigo_venta text,fecha_operacion date,efectivo_entregado numeric,cambio numeric,fecha_hora_facturacion timestamp,
    isv_15 numeric,isv_18 numeric,id_sesion_caja bigint,id_config_facturacion int,id_rango_cai int,numero_factura_fiscal text,facturacion_snapshot jsonb);
  CREATE TABLE facturas_cobros (id_factura_cobro serial PRIMARY KEY,id_factura int,id_sesion_caja bigint,id_caja bigint,id_sucursal int,id_usuario_ejecutor int,
    id_metodo_pago int,monto numeric,referencia text,observacion text,id_cuenta_division int,fecha_cobro timestamp,fecha_creacion timestamp);
  CREATE TABLE detalle_facturas (id_detalle_factura serial PRIMARY KEY,id_factura int,id_producto int,id_descuento int,cantidad numeric,
    precio_unitario numeric,sub_total numeric,total_detalle numeric,id_pedido int,id_detalle_pedido int,tipo_item text,id_receta int,origen_snapshot jsonb);
  CREATE TABLE detalle_facturas_origen (id_detalle_factura int PRIMARY KEY,id_detalle_pedido int,tipo_item text,id_producto int,id_receta int,origen_snapshot jsonb);
  CREATE TABLE detalle_factura_extras (id_detalle_factura_extra serial PRIMARY KEY,id_detalle_factura int);
  CREATE TABLE descuentos (id_descuento int PRIMARY KEY,monto_descuento numeric);
  CREATE TABLE facturacion_correlativos_diarios (id_correlativo serial,id_sucursal int,fecha_operacion date,tipo_documento text,prefijo text,
    ultimo_numero int,actualizado_en timestamp,UNIQUE(id_sucursal,fecha_operacion,tipo_documento));
  CREATE TABLE facturacion_config_sucursal (id_config serial,id_sucursal int UNIQUE,prefijo_venta text,prefijo_reversion text,
    longitud_correlativo int,reinicio_diario bool,modo_fiscal text,mostrar_logo_ticket bool,ancho_ticket_mm int,activo bool,
    nombre_emisor text,rtn_emisor text,direccion_emisor text,telefono_emisor text,correo_emisor text,logo_url text,id_archivo_logo int,
    texto_encabezado_ticket text,texto_pie_ticket text,mostrar_rtn bool,mostrar_direccion bool,mostrar_telefono bool,mostrar_correo bool,
    mostrar_datos_fiscales bool,mostrar_cai_ticket bool,mostrar_numero_fiscal_ticket bool,mostrar_codigo_interno_ticket bool,
    aplicar_impuestos bool,mostrar_impuestos_ticket bool,mostrar_importe_exento bool,mostrar_importe_gravado_15 bool,mostrar_isv_15 bool,
    mostrar_importe_gravado_18 bool,mostrar_isv_18 bool,mostrar_total_isv bool,mostrar_descuento_linea bool,mostrar_descuento_porcentaje_linea bool,
    mostrar_descuento_total bool,imprimir_comprobante_reversion bool,mostrar_venta_original_reversion bool,mostrar_codigo_reversion bool,
    mostrar_usuario_reversion bool,mostrar_caja_sesion_reversion bool,mostrar_motivo_reversion bool,mostrar_detalle_reversion bool,
    mostrar_total_reversion bool);
  CREATE VIEW v_sucursales_info AS SELECT id_sucursal,nombre_sucursal,NULL::text AS texto_direccion,
    NULL::text AS texto_telefono,NULL::text AS texto_correo FROM sucursales;
  CREATE TABLE usuarios (id_usuario int PRIMARY KEY,nombre_usuario text,id_empleado int);
  CREATE TABLE empleados (id_empleado int PRIMARY KEY,id_persona int);
  CREATE TABLE personas (id_persona int PRIMARY KEY,nombre text,apellido text);
  CREATE TABLE clientes (id_cliente int PRIMARY KEY,id_persona int);
  CREATE TABLE combos (id_combo int PRIMARY KEY);
  INSERT INTO usuarios VALUES (10,'operador-sintético',NULL);
  INSERT INTO cajas VALUES (1,1,true,'SINTETICA','Caja de prueba');
  INSERT INTO cajas_sesiones (id_sesion_caja,id_caja,id_sucursal,id_estado_sesion_caja,id_usuario_responsable) VALUES (1,1,1,1,10);
  INSERT INTO cat_cajas_sesiones_estados VALUES (1,'ABIERTA');
  INSERT INTO cajas_sesiones_participantes
    (id_participacion_caja,id_sesion_caja,id_usuario,id_rol_participacion_caja,activo) VALUES (1,1,10,1,true);
  INSERT INTO cat_cajas_roles_participacion VALUES (1,'RESPONSABLE');
  INSERT INTO cajas_usuarios_autorizados VALUES (1,1,1,10,true,true,false);
  INSERT INTO cat_metodos_pago VALUES (1,'EFECTIVO','Efectivo',true,true),(2,'TRANSFERENCIA','Transferencia',false,true);
  INSERT INTO facturacion_config_sucursal (id_sucursal,prefijo_venta,longitud_correlativo,modo_fiscal,activo)
    VALUES (1,'VTA',5,'INTERNO',true);
`;

test('Confirmación comercial con PostgreSQL local aislado', { skip: !port || !password, timeout: 60_000 }, async (t) => {
  const connection = { host: '127.0.0.1', port, database, user, password, ssl: false, statement_timeout: 8000 };
  const pool = new pg.Pool(connection);
  t.after(() => pool.end());
  const { rows: [identity] } = await pool.query('SELECT current_database() AS db, current_user AS role, host(inet_server_addr()) AS host');
  assert.deepEqual(identity, { db: database, role: user, host: '127.0.0.1' });
  await pool.query(schema);
  await pool.query(await readFile(new URL('../sql/2026-12-03_public_menu_intentos_cerrados.sql', import.meta.url), 'utf8'));
  const stockSql = await readFile(new URL('../sql/2026-06-11_fase_3d_inventario_productos_maestros_por_sucursal.sql', import.meta.url), 'utf8');
  const stockFunction = stockSql.match(/CREATE OR REPLACE FUNCTION public\.fn_mov_inv_apply_stock\(\)[\s\S]*?\$function\$;/)?.[0];
  assert.ok(stockFunction);
  await pool.query(stockFunction);
  await pool.query('CREATE TRIGGER tr_mov_inv_apply_stock BEFORE INSERT ON movimientos_inventario FOR EACH ROW EXECUTE FUNCTION public.fn_mov_inv_apply_stock()');
  await pool.query(`CREATE UNIQUE INDEX ux_mov_inv_linea_salida_producto
    ON movimientos_inventario (id_ref,id_detalle_pedido,tipo,origen_consumo,id_producto)
    WHERE ref_origen IN ('PEDIDO','FALTANTE_COCINA') AND tipo='SALIDA'
      AND id_ref IS NOT NULL AND id_detalle_pedido IS NOT NULL
      AND origen_consumo IS NOT NULL AND id_producto IS NOT NULL`);
  await pool.query(salesSchema);
  for (const migration of [
    '20261206161712_cuentas_abiertas_v1.sql',
    '20261206163903_cuentas_abiertas_guardias_v2.sql',
    '20261206165124_cuentas_abiertas_snapshot_hijos_v3.sql'
  ]) {
    await pool.query(await readFile(new URL('../sql/' + migration, import.meta.url), 'utf8'));
  }
  const alertSql = await readFile(new URL('../sql/2026-06-03_03_pedidos_inventario_alertas.sql', import.meta.url), 'utf8');
  const alertTable = alertSql.match(/^CREATE TABLE IF NOT EXISTS public\.pedidos_inventario_alertas \([\s\S]*?^\);/m)?.[0];
  assert.ok(alertTable);
  await pool.query(alertTable);
  for (const [file, name] of [
    ['2026-06-24_harden_ventas_rpc_caja_session.sql', 'fn_ventas_assert_caja_session_write_open'],
    ['2026-06-26_reconcile_caja_financial_lock.sql', 'fn_ventas_caja_financial_lock_key'],
    ['2026-06-26_reconcile_caja_financial_lock.sql', 'fn_ventas_lock_caja_financial_session']
  ]) {
    const source = await readFile(new URL('../sql/' + file, import.meta.url), 'utf8');
    const start = source.indexOf('CREATE OR REPLACE FUNCTION public.' + name + '(');
    const definition = source.slice(start).match(/^CREATE OR REPLACE FUNCTION[\s\S]*?AS (\$[a-z_]*\$)[\s\S]*?\1;/i)?.[0];
    assert.ok(definition, name);
    await pool.query(definition);
  }

  const previousFlag = process.env.CATALOGO_MAESTRO_READS_ENABLED;
  process.env.CATALOGO_MAESTRO_READS_ENABLED = 'true';
  t.after(() => {
    if (previousFlag === undefined) delete process.env.CATALOGO_MAESTRO_READS_ENABLED;
    else process.env.CATALOGO_MAESTRO_READS_ENABLED = previousFlag;
  });
  const hooks = new AsyncLocalStorage();
  const commercialWrites = [];
  const query = pool.query.bind(pool);
  const effectivePool = () => hooks.getStore()?.pool || pool;
  const connect = async () => {
    const client = await effectivePool().connect();
    return {
      async query(sql, params) {
        await hooks.getStore()?.before?.(sql);
        if (/^\s*(?:INSERT INTO|UPDATE)\s+(?:public\.)?(?:pedidos\w*|detalle_pedido|movimientos_inventario)\b/i.test(sql)) {
          commercialWrites.push(sql);
        }
        const result = await client.query(sql, params);
        await hooks.getStore()?.after?.(sql);
        return result;
      },
      release: () => client.release()
    };
  };

  mock.module('../config/db-connection.js', { defaultExport: { connect, query: (...args) => effectivePool().query(...args) } });
  mock.module('../utils/emailService.js', { namedExports: { enviarCorreo: async () => hooks.getStore()?.sendEmail?.() } });
  const queries = await import('../routers/public_menu/publicMenuQueries.js');
  mock.module('../routers/public_menu/publicMenuQueries.js', {
    namedExports: {
      ...queries,
      fetchPublicBranchAvailabilityByIdQuery: async (idSucursal, db = pool) => {
        const { rows: [branch] } = await db.query('SELECT * FROM sucursales WHERE id_sucursal = $1', [idSucursal]);
        return branch && { ...branch, horario_operativo_configurado: true, abierto_por_horario: true };
      }
    }
  });
  const { createPublicOrderService, getPublicCatalogService, recoverPublicOrderService } =
    await import('../routers/public_menu/publicMenuService.js');
  const { closePublicOrderAttemptController, createPublicOrderController, getPublicCatalogController, recoverPublicOrderController } =
    await import('../routers/public_menu/publicMenuController.js');
  const { validateCatalogQuery, validateCreateOrderBody, validateRecoverOrderBody } =
    await import('../routers/public_menu/publicMenuValidators.js');
  const permissions = await import('../middleware/checkPermission.js');
  const branchScope = await import('../utils/sucursalScope.js');
  mock.module('../middleware/checkPermission.js', { namedExports: {
    ...permissions,
    checkPermission: () => (req, res, next) => next(),
    requestHasAnyPermission: async () => true,
    requestHasAnyRole: async () => true
  } });
  mock.module('../utils/sucursalScope.js', { namedExports: {
    ...branchScope,
    resolveRequestUserSucursalScope: async () => ({ idUsuario: auth.idUsuario, userSucursalId: 1, allowedSucursalIds: [1] })
  } });
  const loyalty = await import('../modules/fidelizacion/index.js');
  mock.module('../modules/fidelizacion/index.js', { namedExports: {
    ...loyalty,
    reservePaidInvoiceAccumulation: async () => null,
    notifyPaidInvoice: async () => {}
  } });
  const { default: ventas } = await import('../routers/ventas.js');
  const { default: cajas } = await import('../routers/cajas.js');
  const { default: cocina } = await import('../routers/cocina.js');
  const { fetchProductoMap } = await import('../routers/ventas/services/ventasReadService.js');
  const { validarYDescontarPedido } = await import('../services/inventarioPedidoService.js');
  const requestFixtures = new Map();
  let nextRequestFixture = 0;
  const app = express();
  app.use((req, res, next) => {
    const fixture = requestFixtures.get(req.get('x-commercial-test-fixture'));
    return fixture ? hooks.run(fixture, next) : next();
  });
  app.use(express.json());
  const authenticateFixture = (req, res, next) => {
    req.publicMenu = { auth };
    next();
  };
  const publicMenu = express.Router();
  publicMenu.get('/catalogo', validateCatalogQuery, getPublicCatalogController);
  publicMenu.post('/pedidos', authenticateFixture, validateCreateOrderBody, createPublicOrderController);
  publicMenu.post('/pedidos/recuperar', authenticateFixture, validateRecoverOrderBody, recoverPublicOrderController);
  publicMenu.post('/pedidos/cerrar-intento', authenticateFixture, validateRecoverOrderBody, closePublicOrderAttemptController);
  app.use('/api/public-menu', publicMenu);
  app.use(publicMenu);
  app.use((req, res, next) => {
    req.user = { id_usuario: auth.idUsuario };
    next();
  }, ventas, cajas, cocina);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const create = (key, { items = [product(2)], total = 50, type = 'pickup', business } = {}) =>
    createPublicOrderService({
      idSucursal: 1, tipoPedido: type, idempotencyKey: key, confirmedTotal: total, items, auth,
      business: { contacto: contact, pago: { metodo: 'caja' }, ...business }
    });
  const request = async (path, { method = 'GET', data, headers = {} } = {}) => {
    const requestHeaders = { 'content-type': 'application/json', ...headers };
    const fixture = hooks.getStore();
    const fixtureId = fixture ? String(++nextRequestFixture) : null;
    if (fixtureId) {
      requestFixtures.set(fixtureId, fixture);
      requestHeaders['x-commercial-test-fixture'] = fixtureId;
    }
    try {
      const response = await fetch(baseUrl + path, {
        method, headers: requestHeaders,
        body: data === undefined ? undefined : JSON.stringify(data)
      });
      return { status: response.status, body: await response.json() };
    } finally {
      if (fixtureId) requestFixtures.delete(fixtureId);
    }
  };
  const postJson = (path, data, headers) => request(path, { method: 'POST', data, headers });
  const prepare = (id, estadoDestino = 'EN_PREPARACION') =>
    request('/cocina/pedidos/' + id + '/estado', { method: 'PUT', data: { estado_destino: estadoDestino } });
  const confirmPayment = (id) => postJson('/ventas/pedidos-menu/' + id + '/confirmar-pago', {});
  const payAtRegister = async (id, key, payment) => {
    const caja = await request('/ventas/cajas/mi-sesion-activa?id_sucursal=1');
    assert.equal(caja.status, 200, JSON.stringify(caja.body));
    assert.equal(caja.body.activa, true);
    return postJson('/ventas/pedidos/' + id + '/registrar-pago',
      { id_sesion_caja: caja.body.session.id_sesion_caja, ...payment }, { 'idempotency-key': key });
  };
  const post = (key, total, items = [product(2)]) => postJson('/pedidos', {
    id_sucursal: 1, tipo_pedido: 'pickup', idempotency_key: key, total, items,
    contacto: contact, pago: { metodo: 'caja' }
  });
  const counts = async () => (await query(`
    SELECT (SELECT COUNT(*) FROM pedidos) AS pedidos, (SELECT COUNT(*) FROM detalle_pedido) AS detalle,
      (SELECT COUNT(*) FROM pedidos_contacto) AS contacto, (SELECT COUNT(*) FROM pedidos_contexto) AS contexto,
      (SELECT COUNT(*) FROM pedidos_pago_control) AS pago, (SELECT COUNT(*) FROM pedidos_delivery) AS delivery,
      (SELECT COUNT(*) FROM movimientos_inventario) AS movimientos
  `)).rows[0];
  const closed = async (key) => (await query(
    'SELECT 1 FROM public_menu_intentos_cerrados WHERE id_cliente = $1 AND idempotency_key = $2',
    [auth.idCliente, key]
  )).rowCount === 1;
  const assertRejected = async (key, work, reason) => {
    const before = await counts();
    const writes = commercialWrites.length;
    await assert.rejects(work, { status: 400, publicOrderReview: reason });
    assert.equal(commercialWrites.length, writes);
    assert.deepEqual(await counts(), before);
    assert.equal(await closed(key), true);
  };

  await t.test('con caché fría un pool de una conexión completa catálogo, pedido y confirmación por correo', async (sub) => {
    const single = new pg.Pool({ ...connection, max: 1, connectionTimeoutMillis: 1500 });
    sub.after(() => single.end());
    let emails = 0;
    const [order, catalog] = await hooks.run({
      pool: single,
      async sendEmail() {
        await single.query('SELECT 1');
        emails += 1;
      }
    }, () => Promise.all([
      create('pm-e10-pool-unitario'),
      getPublicCatalogService({ idSucursal: 1, tipoPedido: 'pickup', forConfirmation: true })
    ]));
    assert.equal(order.total, 50);
    assert.equal(catalog.items.length, 4);
    assert.equal(emails, 1);
    assert.equal(single.waitingCount, 0);
    assert.equal(single.idleCount, 1);
  });

  await t.test('el GET de confirmación lee el precio nuevo mientras las lecturas ordinarias comparten el GET retenido', async () => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const context = { idSucursal: 1, tipoPedido: 'pickup' };
    const late = hooks.run({
      async after(sql) {
        if (!sql.includes('FROM detalle_menu dm')) return;
        entered.resolve();
        await resume.promise;
      }
    }, () => getPublicCatalogService(context));
    try {
      await Promise.race([entered.promise, late.then(() => assert.fail('El GET no quedó retenido'))]);
      const ordinary = getPublicCatalogService(context);
      await query('UPDATE detalle_menu SET precio_publico = 29 WHERE id_detalle_menu = 7');
      const fresh = await fetch(baseUrl + '/catalogo?id_sucursal=1&tipo_pedido=pickup&confirmacion=1');
      assert.equal(fresh.status, 200);
      assert.equal(fresh.headers.get('cache-control'), 'no-store');
      assert.equal((await fresh.json()).data.items[0].precio.final, 29);
      resume.resolve();
      assert.equal((await late).items[0].precio.final, 25);
      assert.equal((await ordinary).items[0].precio.final, 25);

      const key = 'pm-e10-precio-cambio';
      const before = await counts();
      const writes = commercialWrites.length;
      const rejected = await post(key, '50.00');
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, 'PUBLIC_MENU_BAD_REQUEST');
      assert.equal(rejected.body.review_reason, 'TOTAL_CHANGED');
      assert.ok(rejected.body.request_id);
      assert.equal(await closed(key), true);
      assert.deepEqual(await counts(), before);
      assert.equal(commercialWrites.length, writes);
      assert.equal((await post(key, 58)).status, 409);
      assert.equal((await post('pm-e10-precio-reconfirmado', 58)).status, 201);
    } finally {
      resume.resolve();
      await query('UPDATE detalle_menu SET precio_publico = NULL WHERE id_detalle_menu = 7');
    }
  });

  await t.test('las cantidades de un mismo producto se acumulan entre detalles y respetan el mínimo de su almacén', async () => {
    const key = 'pm-e10-producto-acumulado';
    await assertRejected(key, () => create(key, {
      items: [product(6), { id_detalle_menu: 8, cantidad: 5 }], total: 275
    }), 'STOCK_UNAVAILABLE');
  });

  await t.test('el bloqueo de inventario observa la reducción concurrente de stock antes de escribir', async () => {
    const catalog = await getPublicCatalogService({ idSucursal: 1, tipoPedido: 'pickup', forConfirmation: true });
    assert.equal(catalog.items[0].disponibilidad.available, true);
    const writer = await pool.connect();
    const entered = Promise.withResolvers();
    const key = 'pm-e10-stock-concurrente';
    const before = await counts();
    const writes = commercialWrites.length;
    let order;
    try {
      await writer.query('BEGIN');
      await writer.query('UPDATE productos_almacenes SET cantidad = 3 WHERE id_producto = 1 AND id_almacen = 10');
      order = hooks.run({ before(sql) { if (sql.includes('FOR UPDATE OF pa')) entered.resolve(); } },
        () => create(key)).then(() => null, (error) => error);
      await Promise.race([entered.promise, order.then((error) => { throw error || new Error('No se tomó el lock de stock'); })]);
      for (let elapsed = 0; elapsed < 3000; elapsed += 20) {
        const { rows: [state] } = await query(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS waiting"
        );
        if (state.waiting) break;
        if (elapsed + 20 >= 3000) assert.fail('Faltó la espera del lock de stock');
        await delay(20);
      }
      await writer.query('COMMIT');
      assert.equal((await order).publicOrderReview, 'STOCK_UNAVAILABLE');
      assert.equal(await closed(key), true);
      assert.deepEqual(await counts(), before);
      assert.equal(commercialWrites.length, writes);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
      if (order) await order;
      await query('UPDATE productos_almacenes SET cantidad = 12 WHERE id_producto = 1 AND id_almacen = 10');
    }
  });

  await t.test('un rechazo en curso sella la misma llave antes de que pueda registrar un segundo POST', async () => {
    const key = 'pm-e10-rechazo-concurrente';
    const insertedClosure = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const before = await counts();
    const writes = commercialWrites.length;
    const rejection = hooks.run({
      async after(sql) {
        if (!sql.includes('INSERT INTO public.public_menu_intentos_cerrados')) return;
        insertedClosure.resolve();
        await resume.promise;
      }
    }, () => create(key, { total: 49 })).then(() => null, (error) => error);
    let retry;
    try {
      await Promise.race([insertedClosure.promise, rejection.then((error) => {
        throw error || new Error('El primer POST terminó antes de insertar el cierre');
      })]);
      retry = create(key).then(() => null, (error) => error);
      for (let elapsed = 0; elapsed < 3000; elapsed += 20) {
        const { rowCount } = await query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (rowCount > 0) break;
        if (elapsed + 20 >= 3000) assert.fail('El reintento no esperó el bloqueo de la llave');
        await delay(20);
      }
    } finally {
      resume.resolve();
    }
    assert.equal((await rejection).publicOrderReview, 'TOTAL_CHANGED');
    assert.equal((await retry).status, 409);
    assert.equal(await closed(key), true);
    assert.equal(commercialWrites.length, writes);
    assert.deepEqual(await counts(), before);
  });

  await t.test('recetas, extras y salsas acumulan insumos compartidos y preservan las porciones de la línea', async () => {
    const items = [
      { id_detalle_menu: 9, cantidad: 2, extras: [{ id_extra: 'hamb-extra-bacon' }],
        salsas_por_unidad: [{ id_salsa: 31, cantidad: 2 }] },
      { id_detalle_menu: 10, cantidad: 1 }
    ];
    const key = 'pm-e10-insumo-compartido';
    await assertRejected(key, () => create(key, { items, total: '92.70' }), 'STOCK_UNAVAILABLE');

    await query('UPDATE insumos_almacenes SET cantidad = 10.5 WHERE id_insumo = 21 AND id_almacen = 10');
    try {
      const accepted = await create('pm-e10-insumo-justo', { items, total: 92.7 });
      assert.equal(accepted.total, 92.7);
      const { rows: [line] } = await query('SELECT configuracion_menu FROM detalle_pedido WHERE id_pedido = $1 AND id_receta = 11', [accepted.id_pedido]);
      assert.equal(line.configuracion_menu.extras[0].id_extra, '61');
      assert.equal(line.configuracion_menu.extras[0].cantidad, 2);
      assert.equal(line.configuracion_menu.extras[0].id_insumo, 21);
      assert.equal(line.configuracion_menu.extras[0].cant, 0.5);
      assert.equal(line.configuracion_menu.extras[0].id_unidad_medida, 1);
      assert.equal(line.configuracion_menu.salsas_por_unidad[0].inventario.cantidad_base_total, 3);
      assert.equal((await counts()).movimientos, '0');
    } finally {
      await query('UPDATE insumos_almacenes SET cantidad = 10 WHERE id_insumo = 21 AND id_almacen = 10');
    }
  });

  await t.test('un menú retirado entre catálogo y POST cierra el intento antes de insertar', async () => {
    const catalog = await getPublicCatalogService({ idSucursal: 1, tipoPedido: 'pickup', forConfirmation: true });
    assert.equal(catalog.items[0].precio.final, 25);
    await query('UPDATE menu SET activo = false');
    try {
      await assertRejected('pm-e10-menu-retirado', () => create('pm-e10-menu-retirado'), 'CATALOG_CHANGED');
    } finally {
      await query('UPDATE menu SET activo = true');
    }
  });

  await t.test('una coincidencia parcial no devuelve un pedido previo ni escribe o permite cerrar el intento', async () => {
    const prefix = 'pm-e10-parcial';
    const fullKey = prefix + '-existente';
    const order = await create(fullKey);
    const before = await counts();
    const writes = commercialWrites.length;
    assert.equal((await post(prefix, 50)).status, 409);
    const attempt = { id_sucursal: 1, idempotency_key: prefix };
    assert.equal((await postJson('/pedidos/recuperar', attempt)).status, 404);
    assert.equal((await postJson('/pedidos/cerrar-intento', attempt)).status, 409);
    assert.equal(await closed(prefix), false);
    assert.equal((await post(fullKey, 50)).body.data.id_pedido, order.id_pedido);
    assert.equal(commercialWrites.length, writes);
    assert.deepEqual(await counts(), before);
  });

  await t.test('el total ausente o inválido se rechaza antes de escribir y los replays usan el pedido registrado', async () => {
    const before = await counts();
    const writes = commercialWrites.length;
    for (const [key, total] of [['pm-e10-sin-total', undefined], ['pm-e10-fraccion-centavo', '50.001']]) {
      const rejected = await post(key, total);
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.review_reason, 'TOTAL_REQUIRED');
      assert.equal(await closed(key), true);
    }
    assert.deepEqual(await counts(), before);
    assert.equal(commercialWrites.length, writes);
    const key = 'pm-e10-replay-historico';
    const created = await create(key);
    const after = await counts();
    await query('UPDATE menu SET activo = false');
    await query('UPDATE sucursales SET estado = false WHERE id_sucursal = 1');
    try {
      const replay = await post(key, undefined);
      assert.equal(replay.status, 200);
      assert.equal(replay.body.data.id_pedido, created.id_pedido);
      assert.equal(replay.body.data.total, 50);
      assert.equal(replay.body.data.idempotency.replayed, true);
      const recovered = await recoverPublicOrderService({ idSucursal: 1, auth, idempotencyKey: key });
      assert.equal(recovered.id_pedido, created.id_pedido);
      assert.deepEqual(await counts(), after);
    } finally {
      await query('UPDATE menu SET activo = true');
      await query('UPDATE sucursales SET estado = true WHERE id_sucursal = 1');
    }
  });

  await t.test('consumo local, retiro y delivery conservan canal, estados, impuestos y pago pendiente', async () => {
    const modes = [
      ['dine-in', 'LOCAL', 'LOCAL', 4, { servicio: { mesa: '12' }, pago: {} }],
      ['pickup', 'PARA_LLEVAR', 'RECOGER', 5, { pago: { metodo: 'transferencia' } }],
      ['delivery', 'DELIVERY', 'DELIVERY', 6, { pago: { metodo: 'transferencia', comprobante_transferencia: 'prueba' },
        entrega: { direccion: 'Dirección sintética', referencia: 'Referencia sintética' } }]
    ];
    for (const [type, service, delivery, mode, business] of modes) {
      const order = await create('pm-e10-modalidad-' + type, { type, business });
      const { rows: [row] } = await query(`
        SELECT p.descripcion_envio,p.tipo_entrega,p.id_estado_pedido,p.estado_pago,p.origen_pedido,p.canal,p.isv,
          p.total,p.sub_total,c.id_modalidad_entrega,pc.id_estado_pago_pedido,pc.monto_total,pc.monto_pagado,
          d.id_estado_delivery,d.costo_envio
        FROM pedidos p JOIN pedidos_contexto c USING (id_pedido)
        JOIN pedidos_pago_control pc USING (id_pedido)
        LEFT JOIN pedidos_delivery d USING (id_pedido) WHERE p.id_pedido = $1
      `, [order.id_pedido]);
      assert.deepEqual(row, {
        descripcion_envio: service, tipo_entrega: delivery, id_estado_pedido: 7,
        estado_pago: 'PENDIENTE_VALIDACION', origen_pedido: 'MENU', canal: 'MENU_PUBLICO', isv: '0',
        total: '50', sub_total: '50', id_modalidad_entrega: mode, id_estado_pago_pedido: 8,
        monto_total: '50', monto_pagado: '0', id_estado_delivery: type === 'delivery' ? 9 : null,
        costo_envio: type === 'delivery' ? '0' : null
      });
    }
  });

  await t.test('un fallo de persistencia revierte cabecera y pagos y permite recuperar o cerrar con la misma llave', async () => {
    const key = 'pm-e10-rollback-escritura';
    const before = await counts();
    await assert.rejects(hooks.run({
      before(sql) { if (/INSERT INTO detalle_pedido/.test(sql)) throw new Error('Fallo sintético de detalle'); }
    }, () => create(key)), /Fallo sintético de detalle/);
    assert.deepEqual(await counts(), before);
    assert.equal(await closed(key), false);
    const attempt = { id_sucursal: 1, idempotency_key: key };
    const recovered = await postJson('/pedidos/recuperar', attempt);
    assert.equal(recovered.status, 404);
    assert.equal(await closed(key), false);
    assert.equal((await postJson('/pedidos/cerrar-intento', attempt)).body.data.estado_intento, 'CERRADO');
    assert.equal(await closed(key), true);
    assert.equal((await post(key, 50)).status, 409);
    assert.deepEqual(await counts(), before);
  });

  await t.test('Ventas comparte el fallo del bloqueo legado y Landing confirma el rechazo sin insertar un pedido', async () => {
    const before = await counts();
    const writes = commercialWrites.length;
    process.env.CATALOGO_MAESTRO_READS_ENABLED = 'false';
    try {
      await assertRejected('pm-e10-stock-legado', () => create('pm-e10-stock-legado'), 'CHECKOUT_UNAVAILABLE');
      process.env.CATALOGO_MAESTRO_READS_ENABLED = 'true';
      await query('UPDATE productos_mapeo_maestro SET id_producto_maestro = 999 WHERE id_producto_maestro = 1');
      await assert.rejects(fetchProductoMap(pool, [1], { idSucursal: 1 }), {
        code: '0A000', routine: 'make_outerjoininfo'
      });
      await assertRejected('pm-e10-sin-mapeo-maestro', () => create('pm-e10-sin-mapeo-maestro'), 'CHECKOUT_UNAVAILABLE');
      assert.deepEqual(await counts(), before);
      assert.equal(commercialWrites.length, writes);
    } finally {
      process.env.CATALOGO_MAESTRO_READS_ENABLED = 'true';
      await query('UPDATE productos_mapeo_maestro SET id_producto_maestro = 1 WHERE id_producto_maestro = 999');
    }
  });

  await t.test('una configuración de delivery inválida revierte incluso las escrituras parciales y cierra la llave', async () => {
    const key = 'pm-e11-delivery-sin-estado';
    const before = await counts();
    const writes = commercialWrites.length;
    await query('UPDATE cat_delivery_estados SET estado = false WHERE id_estado_delivery = 9');
    try {
      await assert.rejects(create(key, {
        type: 'delivery', business: {
          pago: { metodo: 'transferencia', comprobante_transferencia: 'sintético' },
          entrega: { direccion: 'Dirección sintética', referencia: 'Referencia sintética' }
        }
      }), { status: 400, publicOrderReview: 'CHECKOUT_UNAVAILABLE' });
      assert.ok(commercialWrites.length > writes);
      assert.deepEqual(await counts(), before);
      assert.equal(await closed(key), true);
      assert.equal((await post(key, 50)).status, 409);
    } finally {
      await query('UPDATE cat_delivery_estados SET estado = true WHERE id_estado_delivery = 9');
    }
  });

  await t.test('un rechazo cuyo cierre no se puede guardar no autoriza liberar la llave', async () => {
    const key = 'pm-e11-cierre-no-confirmado';
    const before = await counts();
    await assert.rejects(hooks.run({
      before(sql) {
        if (sql.includes('INSERT INTO public.public_menu_intentos_cerrados')) throw new Error('Cierre sintético fallido');
      }
    }, () => create(key, { total: 49 })), /Cierre sintético fallido/);
    assert.deepEqual(await counts(), before);
    assert.equal(await closed(key), false);
    const attempt = { id_sucursal: 1, idempotency_key: key };
    assert.equal((await postJson('/pedidos/recuperar', attempt)).status, 404);
    assert.equal((await postJson('/pedidos/cerrar-intento', attempt)).body.data.estado_intento, 'CERRADO');
  });

  await t.test('Ventas bloquea maestro y alias legado en la misma fila y rechaza referencias duplicadas', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const master = await fetchProductoMap(client, [1], { idSucursal: 1 });
      const legacy = await fetchProductoMap(client, [101], { idSucursal: 1 });
      assert.deepEqual([master.get(1).id_producto_maestro, legacy.get(101).id_producto_maestro], [1, 1]);
      assert.deepEqual([master.get(1).id_almacen, legacy.get(101).id_almacen], [10, 10]);
      assert.equal((await fetchProductoMap(client, [1, 101], { idSucursal: 1 })).size, 0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  await t.test('Landing admite un alias legado mapeado y rechaza mezclarlo con su maestro en el mismo pedido', async () => {
    await query('INSERT INTO detalle_menu VALUES (11,1,101,NULL,5,NULL,true,true)');
    const alias = { id_detalle_menu: 11, cantidad: 1 };
    const key = 'pm-e11-alias-y-maestro';
    try {
      const order = await create('pm-e11-alias-legado', { items: [alias], total: 25 });
      const { rows: [line] } = await query('SELECT id_producto FROM detalle_pedido WHERE id_pedido=$1', [order.id_pedido]);
      assert.equal(line.id_producto, 101);
      await assertRejected(key, () => create(key, { items: [product(1), alias], total: 50 }), 'STOCK_UNAVAILABLE');
    } finally {
      await query('UPDATE detalle_menu SET estado=false WHERE id_detalle_menu=11');
    }
  });

  await t.test('Landing, confirmación, Cocina, Inventario y cobro con factura operan sobre el mismo pedido', async () => {
    const key = 'pm-e11-pago-y-cocina';
    const stock = async () => Number((await query('SELECT cantidad FROM insumos_almacenes WHERE id_insumo=21 AND id_almacen=10')).rows[0].cantidad);
    await query('UPDATE insumos_almacenes SET cantidad=10.5 WHERE id_insumo=21 AND id_almacen=10');
    try {
      const order = await create(key, {
        items: [
          { id_detalle_menu: 9, cantidad: 2, extras: [{ id_extra: 61 }], salsas_por_unidad: [{ id_salsa: 31, cantidad: 2 }] },
          { id_detalle_menu: 10, cantidad: 1 }
        ],
        total: 92.7
      });
      assert.equal(await stock(), 10.5);
      const before = await counts();
      const confirmed = await confirmPayment(order.id_pedido);
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      assert.equal(confirmed.body.estado_pedido, 'EN_COCINA');
      assert.ok(confirmed.body.visible_en_cocina_at);
      assert.equal(confirmed.body.estado_pago, 'PAGADO_CONFIRMADO');
      assert.deepEqual(await counts(), before);
      const attempt = { id_sucursal: 1, idempotency_key: key };
      assert.equal((await postJson('/api/public-menu/pedidos/recuperar', attempt)).body.data.estado_pago, 'PENDIENTE_PAGO');
      const preparing = await prepare(order.id_pedido);
      assert.equal(preparing.status, 200, JSON.stringify(preparing.body));
      assert.equal(preparing.body.estado_actual, 'EN_PREPARACION');
      const { rows: movements } = await query(`
        SELECT origen_consumo, SUM(cantidad)::float8 AS cantidad FROM movimientos_inventario
        WHERE id_ref = $1 GROUP BY origen_consumo ORDER BY origen_consumo
      `, [order.id_pedido]);
      assert.deepEqual(movements, [
        { origen_consumo: 'EXTRA', cantidad: 1 },
        { origen_consumo: 'RECETA', cantidad: 5.5 },
        { origen_consumo: 'SALSA', cantidad: 3 }
      ]);
      assert.equal(await stock(), 1);
      assert.equal((await prepare(order.id_pedido)).status, 200);
      assert.equal((await prepare(order.id_pedido, 'LISTO_PARA_ENTREGA')).body.estado_actual, 'LISTO_PARA_ENTREGA');
      const saleBody = { id_metodo_pago: 1, monto_recibido: 100 };
      const saleKey = 'pm-e11-cobro-con-factura';
      const sale = await payAtRegister(order.id_pedido, saleKey, saleBody);
      assert.equal(sale.status, 201, JSON.stringify(sale.body));
      const { rows: [invoice] } = await query(`
        SELECT f.id_factura,f.codigo_venta,f.isv_15,f.facturacion_snapshot,c.monto,f.cambio
        FROM facturas f JOIN facturas_cobros c USING (id_factura) WHERE f.id_pedido=$1
      `, [order.id_pedido]);
      assert.match(invoice.codigo_venta, /^VTA-/);
      assert.ok(invoice.facturacion_snapshot);
      assert.equal(Number(invoice.monto), 92.7);
      assert.equal(Number(invoice.cambio), 7.3);
      assert.equal(Number(invoice.isv_15), 0);
      const invoiceTotal = await query('SELECT SUM(total_detalle) AS total FROM detalle_facturas WHERE id_factura=$1', [invoice.id_factura]);
      assert.equal(Number(invoiceTotal.rows[0].total), 92.7);
      assert.equal((await payAtRegister(order.id_pedido, saleKey, saleBody)).body.idempotent_replay, true);
      assert.equal((await postJson('/api/public-menu/pedidos/recuperar', attempt)).body.data.estado_pago, 'PAGADO_CONFIRMADO');
      assert.equal((await prepare(order.id_pedido, 'COMPLETADO')).body.estado_actual, 'COMPLETADO');
      assert.equal((await query('SELECT COUNT(*)::int AS total FROM movimientos_inventario WHERE id_ref=$1',
        [order.id_pedido])).rows[0].total, 4);
      assert.equal(await stock(), 1);
    } finally {
      await query('UPDATE insumos_almacenes SET cantidad=10 WHERE id_insumo=21 AND id_almacen=10');
    }
  });

  await t.test('delivery mixto pasa por Cocina y Caja con el cobro y los dos tipos de recurso', async () => {
    const key = 'pm-e12-delivery-mixto';
    const created = await postJson('/api/public-menu/pedidos', {
      id_sucursal: 1, tipo_pedido: 'delivery', idempotency_key: key,
      items: [product(1), { id_detalle_menu: 10, cantidad: 1 }], total: 37.3, contacto: contact,
      pago: { metodo: 'transferencia', comprobante_transferencia: 'prueba-mixta' },
      entrega: { direccion: 'Dirección de prueba', referencia: 'Referencia de prueba' }
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.data.id_pedido;
    assert.equal((await confirmPayment(id)).body.estado_pedido, 'EN_COCINA');
    assert.equal((await prepare(id)).body.estado_actual, 'EN_PREPARACION');
    assert.equal((await prepare(id, 'LISTO_PARA_ENTREGA')).body.estado_actual, 'LISTO_PARA_ENTREGA');
    const sale = await payAtRegister(id, key + '-caja', { id_metodo_pago: 2, referencia_pago: 'prueba-mixta' });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    assert.equal(sale.body.total, 37.3);
    assert.equal(sale.body.metodo_pago, 'TRANSFERENCIA');
    assert.deepEqual((await query(`
      SELECT origen_consumo,cantidad::float8 AS cantidad
      FROM movimientos_inventario WHERE id_ref=$1 ORDER BY origen_consumo
    `, [id])).rows, [{ origen_consumo: 'PRODUCTO', cantidad: 1 }, { origen_consumo: 'RECETA', cantidad: 1.5 }]);
  });

  await t.test('la caída de existencias después del pedido mantiene el saldo negativo auditado de Cocina', async () => {
    const key = 'pm-e12-faltante-en-cocina';
    const before = (await query('SELECT cantidad FROM insumos_almacenes WHERE id_insumo=21 AND id_almacen=10')).rows[0].cantidad;
    const created = await postJson('/api/public-menu/pedidos', {
      id_sucursal: 1, tipo_pedido: 'dine-in', idempotency_key: key, total: 24.6,
      items: [{ id_detalle_menu: 10, cantidad: 2 }], contacto: contact, servicio: { mesa: '4' }
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.data.id_pedido;
    assert.equal((await query('SELECT cantidad FROM insumos_almacenes WHERE id_insumo=21 AND id_almacen=10')).rows[0].cantidad, before);
    assert.equal((await query('SELECT 1 FROM movimientos_inventario WHERE id_ref=$1', [id])).rowCount, 0);
    try {
      await query('UPDATE insumos_almacenes SET cantidad=1 WHERE id_insumo=21 AND id_almacen=10');
      assert.equal((await confirmPayment(id)).body.estado_pedido, 'EN_COCINA');
      const preparing = await prepare(id);
      assert.equal(preparing.status, 200, JSON.stringify(preparing.body));
      assert.equal(preparing.body.warning_code, 'STOCK_INSUFICIENTE_PERMITIDO');
      assert.equal((await prepare(id)).status, 200);
      assert.deepEqual((await query(`
        SELECT cantidad::float8 AS cantidad,saldo_despues::float8 AS saldo
        FROM movimientos_inventario WHERE id_ref=$1
      `, [id])).rows, [{ cantidad: 3, saldo: -2 }]);
      assert.equal((await query('SELECT tipo_alerta FROM pedidos_inventario_alertas WHERE id_pedido=$1', [id])).rows[0].tipo_alerta,
        'STOCK_INSUFICIENTE_PERMITIDO');
    } finally {
      await query('UPDATE insumos_almacenes SET cantidad=$1 WHERE id_insumo=21 AND id_almacen=10', [before]);
    }
  });

  const stock = async (warehouse = 10) => (await query(
    'SELECT cantidad::float8 AS cantidad FROM productos_almacenes WHERE id_producto=1 AND id_almacen=$1', [warehouse]
  )).rows[0].cantidad;
  const registeredSale = async (id) => (await query(`
    SELECT f.id_factura,fc.id_metodo_pago,fc.monto::float8 AS monto,f.id_sucursal,
           f.isv_15::float8 AS isv_15,f.isv_18::float8 AS isv_18,fc.id_sesion_caja::int AS id_sesion_caja
    FROM facturas f JOIN facturas_cobros fc USING (id_factura)
    WHERE f.id_pedido=$1 ORDER BY f.id_factura
  `, [id])).rows;
  const productMovements = async (id) => (await query(`
    SELECT id_detalle_pedido,id_producto,id_almacen,id_pedido_trazabilidad,tipo,origen_consumo,ref_origen,
           cantidad::float8 AS cantidad,saldo_antes::float8 AS saldo_antes,saldo_despues::float8 AS saldo_despues
    FROM movimientos_inventario WHERE id_ref=$1 ORDER BY id_detalle_pedido
  `, [id])).rows;
  const productDetails = async (id) => (await query(
    'SELECT id_detalle_pedido FROM detalle_pedido WHERE id_pedido=$1 ORDER BY id_detalle_pedido', [id]
  )).rows.map(({ id_detalle_pedido }) => id_detalle_pedido);
  const postProducts = async (key, options = {}) => {
    const created = await postJson('/api/public-menu/pedidos', {
      id_sucursal: 1, tipo_pedido: 'pickup', idempotency_key: key, total: 50,
      items: [product(2)], contacto: contact, pago: { metodo: 'caja' }, ...options
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.data.id_pedido;
  };
  const expire = (id) => query(`UPDATE pedidos SET validacion_pago_vence_at =
    (NOW() AT TIME ZONE 'America/Tegucigalpa') - interval '1 minute' WHERE id_pedido=$1`, [id]);
  const createAccountFixture = async () => (await query(`
    INSERT INTO cuentas_abiertas (id_sucursal,id_usuario_apertura,id_sesion_caja_apertura)
    VALUES (1,10,1) RETURNING id_cuenta_abierta::int AS id
  `)).rows[0].id;
  const paymentState = async (id) => (await query(`
    SELECT p.estado_pago,c.codigo,p.cancelado_por_timeout_at,
      pc.id_estado_pago_pedido,pc.monto_pagado::float8 AS pagado,pc.monto_pendiente::float8 AS pendiente
    FROM pedidos p
    JOIN pedidos_pago_control pc USING (id_pedido)
    JOIN cat_pedidos_estados_pago c USING (id_estado_pago_pedido)
    WHERE p.id_pedido=$1`, [id])).rows[0];

  await t.test('el vencimiento del menú respeta los diez minutos en sesiones UTC, Honduras y Asia', async () => {
    for (const timezone of ['UTC', 'America/Tegucigalpa', 'Asia/Tokyo']) {
      const sessionPool = new pg.Pool({ ...connection, options: `-c timezone=${timezone}` });
      try {
        await hooks.run({ pool: sessionPool }, async () => {
          const key = 'pm-g-timezone-' + timezone.replace('/', '-');
          const fresh = await postProducts(key + '-nuevo');
          const expired = await postProducts(key + '-vencido');
          const { rows: [deadline] } = await query(`
            SELECT EXTRACT(EPOCH FROM (validacion_pago_vence_at-fecha_hora_pedido))::int AS segundos
            FROM pedidos WHERE id_pedido=$1`, [fresh]);
          assert.equal(deadline.segundos, 600);
          await expire(expired);

          const confirmed = await confirmPayment(fresh);
          assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
          assert.equal((await query('SELECT estado_pago FROM pedidos WHERE id_pedido=$1', [expired])).rows[0].estado_pago, 'PENDIENTE_VALIDACION');
          const rejected = await payAtRegister(expired, key + '-caja', { id_metodo_pago: 1, monto_recibido: 50 });
          assert.equal(rejected.body.code, 'VENTAS_PEDIDO_PAGO_VENCIDO', JSON.stringify(rejected.body));
          assert.deepEqual(await registeredSale(expired), []);
          assert.equal((await confirmPayment(expired)).status, 409);
          const { rows: [cancelled] } = await query(`
            SELECT estado_pago,
              abs(EXTRACT(EPOCH FROM (cancelado_por_timeout_at - (NOW() AT TIME ZONE 'America/Tegucigalpa')))) < 10 AS local
            FROM pedidos WHERE id_pedido=$1`, [expired]);
          assert.deepEqual(cancelled, { estado_pago: 'CANCELADO_TIMEOUT', local: true });
          const control = await paymentState(expired);
          assert.equal(control.codigo, 'CANCELADO_POR_NO_PAGO');
          assert.equal(control.id_estado_pago_pedido, 32);
          assert.equal(control.pagado, 0);
          assert.equal(control.pendiente, 50);
          const recovered = await postJson('/api/public-menu/pedidos/recuperar', {
            id_sucursal: 1, idempotency_key: key + '-vencido'
          });
          assert.equal(recovered.status, 200);
          assert.equal(recovered.body.data.estado_pago, 'CANCELADO_POR_NO_PAGO');
          assert.deepEqual(await registeredSale(expired), []);
          assert.deepEqual(await productMovements(expired), []);
        });
      } finally {
        await sessionPool.end();
      }
    }
  });

  await t.test('un pedido ligado a cuenta abierta conserva el cobro consolidado incluso si su plazo venció', async () => {
    const key = 'pm-h-cuenta-abierta-plazo';
    const id = await postProducts(key);
    const account = await createAccountFixture();
    await query('UPDATE pedidos SET id_cuenta_abierta=$2 WHERE id_pedido=$1', [id, account]);
    await expire(id);

    const confirmed = await confirmPayment(id);
    assert.equal(confirmed.status, 409, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.code, 'CUENTA_COBRO_CONSOLIDADO_REQUERIDO');
    const paid = await payAtRegister(id, key + '-caja', { id_metodo_pago: 1, monto_recibido: 50 });
    assert.equal(paid.status, 409, JSON.stringify(paid.body));
    assert.equal(paid.body.code, 'CUENTA_COBRO_CONSOLIDADO_REQUERIDO');
    assert.deepEqual(await registeredSale(id), []);
    assert.deepEqual(await productMovements(id), []);
    const { rows: [order] } = await query(`SELECT estado_pago, cancelado_por_timeout_at, id_cuenta_abierta::int AS cuenta
      FROM pedidos WHERE id_pedido = $1`, [id]);
    assert.deepEqual(order, { estado_pago: 'PENDIENTE_VALIDACION', cancelado_por_timeout_at: null, cuenta: account });
    assert.equal((await paymentState(id)).codigo, 'PENDIENTE_PAGO');
  });

  await t.test('el vencimiento al confirmar un pedido listo exige un estado canónico activo', async () => {
    const id = await postProducts('pm-lnd04ir-listo-vencido');
    await query('UPDATE pedidos SET id_estado_pedido=9 WHERE id_pedido=$1', [id]);
    await expire(id);
    const initial = await paymentState(id);
    await query('UPDATE cat_pedidos_estados_pago SET estado=false WHERE id_estado_pago_pedido=32');
    try {
      assert.equal((await confirmPayment(id)).status, 409);
      assert.deepEqual(await paymentState(id), initial);
    } finally {
      await query('UPDATE cat_pedidos_estados_pago SET estado=true WHERE id_estado_pago_pedido=32');
    }
    assert.equal((await confirmPayment(id)).status, 409);
    const cancelled = await paymentState(id);
    assert.equal(cancelled.estado_pago, 'CANCELADO_TIMEOUT');
    assert.equal(cancelled.codigo, 'CANCELADO_POR_NO_PAGO');
    assert.deepEqual(await registeredSale(id), []);
    assert.deepEqual(await productMovements(id), []);
  });

  await t.test('vencimiento por listado concurrente protege un abono mientras espera el bloqueo', async () => {
    const expired = await postProducts('pm-lnd04ir-listado-vencido');
    const partial = await postProducts('pm-lnd04ir-listado-abono');
    await expire(expired);
    await expire(partial);
    const writer = await pool.connect();
    const sweepPool = new pg.Pool({ ...connection, application_name: 'lnd04ir-expiry-sweep' });
    try {
      await writer.query('BEGIN');
      await writer.query('UPDATE pedidos_pago_control SET monto_pagado=10,monto_pendiente=40 WHERE id_pedido=$1', [partial]);
      const firstSweep = hooks.run({ pool: sweepPool }, () => request('/ventas/pedidos-menu?id_sucursal=1'));
      let waitingForPayment = false;
      for (let attempt = 0; attempt < 80 && !waitingForPayment; attempt += 1) {
        const waiting = await query(`SELECT 1 FROM pg_stat_activity
          WHERE application_name='lnd04ir-expiry-sweep' AND wait_event_type='Lock'
            AND query LIKE '%estado_pago_cancelado AS%'`);
        waitingForPayment = waiting.rowCount > 0;
        if (!waitingForPayment) await delay(25);
      }
      assert.ok(waitingForPayment, 'El listado debe esperar el control de pago bloqueado');
      const secondSweep = request('/ventas/pedidos-menu?id_sucursal=1');
      await writer.query('COMMIT');
      const scans = await Promise.all([firstSweep, secondSweep]);
      assert.deepEqual(scans.map(({ status }) => status), [200, 200], JSON.stringify(scans));

      const cancelled = await paymentState(expired);
      assert.equal(cancelled.estado_pago, 'CANCELADO_TIMEOUT');
      assert.equal(cancelled.codigo, 'CANCELADO_POR_NO_PAGO');
      assert.equal((await request('/ventas/pedidos-menu?id_sucursal=1')).status, 200);
      assert.deepEqual(await paymentState(expired), cancelled);
      assert.deepEqual(await paymentState(partial), {
        estado_pago: 'PENDIENTE_VALIDACION', codigo: 'PENDIENTE_PAGO',
        cancelado_por_timeout_at: null, id_estado_pago_pedido: 8, pagado: 10, pendiente: 40
      });
      for (const id of [expired, partial]) {
        assert.deepEqual(await registeredSale(id), []);
        assert.deepEqual(await productMovements(id), []);
      }
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
      await sweepPool.end();
    }
  });

  await t.test('un fallo al persistir el vencimiento revierte ambos estados en el listado', async () => {
    const expired = await postProducts('pm-lnd04ir-vencimiento-rollback');
    await expire(expired);
    const initial = await paymentState(expired);
    await query(`
      CREATE FUNCTION fail_expired_pending_order() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.estado_pago = 'CANCELADO_TIMEOUT' THEN RAISE EXCEPTION 'fallo de vencimiento sintético'; END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER fail_expired_pending_order BEFORE UPDATE OF estado_pago ON pedidos
      FOR EACH ROW EXECUTE FUNCTION fail_expired_pending_order();
    `);
    try {
      assert.equal((await request('/ventas/pedidos-menu?id_sucursal=1')).status, 500);
      assert.deepEqual(await paymentState(expired), initial);
    } finally {
      await query('DROP TRIGGER fail_expired_pending_order ON pedidos');
    }
    assert.equal((await request('/ventas/pedidos-menu?id_sucursal=1')).status, 200);
    assert.equal((await paymentState(expired)).codigo, 'CANCELADO_POR_NO_PAGO');
    assert.deepEqual(await registeredSale(expired), []);
    assert.deepEqual(await productMovements(expired), []);
  });

  await t.test('cobro consolidado con PENDIENTE_PAGO revierte fallos y factura una vez ante concurrencia y reintentos', async () => {
    const account = await createAccountFixture();
    const orders = [];
    for (const suffix of ['uno', 'dos']) {
      orders.push(await postProducts('pm-lnd04ir-cuenta-' + suffix, { total: 25, items: [product(1)] }));
    }
    await query(`UPDATE pedidos SET origen_pedido='CAJA',estado_pago='PENDIENTE_PAGO'
      WHERE id_pedido=ANY($1::int[])`, [orders]);
    await query(`UPDATE detalle_pedido SET configuracion_menu=jsonb_set(
      COALESCE(configuracion_menu,'{}'::jsonb),'{cuenta_snapshot}',
      jsonb_build_object('nombre_item','Papas','precio_unitario',25))
      WHERE id_pedido=ANY($1::int[])`, [orders]);
    await query('UPDATE pedidos SET id_cuenta_abierta=$2 WHERE id_pedido=ANY($1::int[])', [orders, account]);
    const initialStock = await stock();
    const cobrar = (key) => postJson('/ventas/cuentas-abiertas/' + account + '/cobrar',
      { id_sucursal: 1, id_sesion_caja: 1, version: 1, id_metodo_pago: 1, monto_recibido: 50 },
      { 'idempotency-key': key });
    const bills = async () => (await query(`
      SELECT f.id_factura,c.monto::float8 AS monto FROM facturas f
      LEFT JOIN facturas_cobros c USING (id_factura) WHERE f.id_cuenta_abierta=$1`, [account])).rows;
    const key = 'pm-lnd04ir-cuenta-cobro';
    let injected = false;
    const failed = await hooks.run({
      before(sql) {
        if (/UPDATE public\.cuentas_abiertas\s+SET estado='CERRADA'/.test(sql)) {
          injected = true;
          throw new Error('fallo de cobro sintético');
        }
      }
    }, () => cobrar(key));
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.ok(injected, 'Debe fallar después de crear la factura y actualizar los pagos');
    assert.deepEqual(await bills(), []);
    for (const id of orders) assert.equal((await paymentState(id)).codigo, 'PENDIENTE_PAGO');

    const concurrent = await Promise.all([cobrar(key), cobrar(key + '-concurrente')]);
    assert.deepEqual(concurrent.map(({ status }) => status).sort(), [201, 409], JSON.stringify(concurrent));
    const winner = concurrent.findIndex(({ status }) => status === 201);
    const invoice = concurrent[winner].body.id_factura;
    const winningKey = winner === 0 ? key : key + '-concurrente';
    const losingKey = winner === 0 ? key + '-concurrente' : key;
    assert.match(concurrent[1 - winner].body.code, /^(CUENTA_CERRADA|VENTAS_CAJAS_CONCURRENT_OPERATION_RETRY)$/);
    const losingRetry = await cobrar(losingKey);
    assert.equal(losingRetry.status, 409);
    assert.equal(losingRetry.body.code, 'CUENTA_CERRADA');
    const replay = await cobrar(winningKey);
    assert.equal(replay.status, 201);
    assert.equal(replay.body.id_factura, invoice);
    assert.deepEqual(await bills(), [{ id_factura: invoice, monto: 50 }]);
    assert.equal((await query('SELECT estado FROM cuentas_abiertas WHERE id_cuenta_abierta=$1', [account])).rows[0].estado, 'CERRADA');
    for (const id of orders) {
      assert.equal((await paymentState(id)).codigo, 'PAGADO_CONFIRMADO');
      assert.deepEqual(await productMovements(id), []);
    }
    assert.equal(await stock(), initialStock);
  });

  await t.test('Caja envía una receta MENU recién pagada a Cocina y el replay no descuenta', async () => {
    const key = 'pm-g-receta-caja';
    const id = await postProducts(key, {
      tipo_pedido: 'dine-in', total: 40.10,
      items: [{ id_detalle_menu: 9, cantidad: 1, salsas_por_unidad: [{ id_salsa: 31, cantidad: 1 }] }]
    });
    const payment = { id_metodo_pago: 1, monto_recibido: 40.10, monto_confirmado: 40.10 };
    const sale = await payAtRegister(id, key + '-caja', payment);
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    const { rows: [state] } = await query(`SELECT replace(ep.descripcion, ' ', '_') AS estado, p.visible_en_cocina_at IS NOT NULL AS visible
      FROM pedidos p JOIN estados_pedido ep USING(id_estado_pedido) WHERE p.id_pedido=$1`, [id]);
    assert.deepEqual(state, { estado: 'EN_COCINA', visible: true });
    assert.deepEqual(await productMovements(id), []);
    assert.equal((await prepare(id)).status, 200);
    assert.equal((await prepare(id, 'LISTO_PARA_ENTREGA')).status, 200);
    const movements = await productMovements(id);
    assert.ok(movements.length > 0);
    const replay = await payAtRegister(id, key + '-caja', payment);
    assert.equal(replay.body.idempotent_replay, true);
    assert.equal(replay.body.id_factura, sale.body.id_factura);
    assert.deepEqual(await productMovements(id), movements);
    const delivery = await request('/ventas/pedidos-menu/' + id + '/estado', { method: 'PUT', data: { estado_destino: 'COMPLETADO' } });
    assert.equal(delivery.status, 200, JSON.stringify(delivery.body));
  });

  await t.test('el importe confirmado incorrecto revierte también las divisiones recién propuestas', async () => {
    const key = 'pm-g-importe-dividido';
    const id = await postProducts(key, { items: [product(1), { id_detalle_menu: 8, cantidad: 1 }] });
    const items = (await productDetails(id)).map((id_detalle_pedido) => ({ id_detalle_pedido }));
    const initial = await stock();
    const rejected = await payAtRegister(id, key + '-caja', {
      id_metodo_pago: 1, monto_recibido: 50, monto_confirmado: 25, cobrar_division_orden: 1,
      cuenta_dividida: [{ etiqueta: 'Persona 1', orden: 1, items }]
    });
    assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
    assert.equal(rejected.body.code, 'VENTAS_MONTO_CONFIRMADO_CAMBIO');
    assert.equal((await query('SELECT 1 FROM ventas_cuenta_divisiones WHERE id_pedido=$1', [id])).rowCount, 0);
    assert.deepEqual(await registeredSale(id), []);
    assert.deepEqual(await productMovements(id), []);
    assert.equal(await stock(), initial);
  });

  for (const [mode, options, payment] of [
    ['dine-in', { servicio: { mesa: '12' } }, { id_metodo_pago: 1, monto_recibido: 50 }],
    ['pickup', {}, { id_metodo_pago: 1, monto_recibido: 50 }],
    ['delivery', {
      pago: { metodo: 'transferencia', comprobante_transferencia: 'prueba' },
      entrega: { direccion: 'Dirección sintética', referencia: 'Referencia sintética' }
    }, { id_metodo_pago: 2, referencia_pago: 'transferencia-sintetica' }]
  ]) await t.test('Caja liquida y descuenta una vez un pedido de productos sin Cocina en ' + mode, async () => {
    const key = 'pm-e14-producto-' + mode;
    const initial = await stock();
    const otherBranch = await stock(20);
    const id = await postProducts(key, { tipo_pedido: mode, ...options });
    const confirmation = await confirmPayment(id);
    assert.equal(confirmation.status, 200, JSON.stringify(confirmation.body));
    assert.equal(confirmation.body.estado_pedido, 'LISTO_PARA_ENTREGA');
    const kitchen = await prepare(id);
    assert.equal(kitchen.status, 409, JSON.stringify(kitchen.body));
    assert.equal(kitchen.body.code, 'VENTAS_PEDIDO_NO_REQUIERE_COCINA');
    assert.equal(await stock(), initial);
    const results = await Promise.all([
      payAtRegister(id, key + '-caja-a', payment),
      payAtRegister(id, key + '-caja-b', payment)
    ]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409], JSON.stringify(results));
    const saleIndex = results.findIndex(({ status }) => status === 201);
    const sale = results[saleIndex];
    const replay = await payAtRegister(id, key + (saleIndex === 0 ? '-caja-a' : '-caja-b'), payment);
    assert.equal(replay.body.idempotent_replay, true);
    assert.equal(replay.body.id_factura, sale.body.id_factura);
    const complete = await request('/ventas/pedidos-menu/' + id + '/estado', { method: 'PUT', data: { estado_destino: 'COMPLETADO' } });
    assert.equal(complete.status, 200, JSON.stringify(complete.body));
    assert.deepEqual(await registeredSale(id), [{
      id_factura: sale.body.id_factura, id_metodo_pago: payment.id_metodo_pago, monto: 50,
      id_sucursal: 1, isv_15: 0, isv_18: 0, id_sesion_caja: sale.body.id_sesion_caja
    }]);
    assert.equal(sale.body.estado_pago, 'PAGADO_CONFIRMADO');
    assert.deepEqual(await productMovements(id), [{
      id_detalle_pedido: (await productDetails(id))[0], id_producto: 1, id_almacen: 10, id_pedido_trazabilidad: id,
      tipo: 'SALIDA', origen_consumo: 'PRODUCTO', ref_origen: 'PEDIDO', cantidad: 2,
      saldo_antes: initial, saldo_despues: initial - 2
    }]);
    assert.equal(await stock(), initial - 2);
    assert.equal(await stock(20), otherBranch);
  });

  await t.test('el primer cobro dividido preserva stock y la liquidación concurrente descuenta todas las líneas', async () => {
    const initial = await stock();
    const key = 'pm-e14-cobro-dividido';
    const id = await postProducts(key, { items: [product(1), { id_detalle_menu: 8, cantidad: 1 }] });
    const detailIds = await productDetails(id);
    const { rows: divisions } = await query(`
      INSERT INTO ventas_cuenta_divisiones (id_pedido,orden,estado,total,monto_pagado,monto_pendiente)
      VALUES ($1,1,'PENDIENTE',25,0,25),($1,2,'PENDIENTE',25,0,25) RETURNING id_cuenta_division
    `, [id]);
    const [first, last] = divisions.map(({ id_cuenta_division }) => id_cuenta_division);
    await query(`INSERT INTO ventas_cuenta_division_items (id_cuenta_division,id_detalle_pedido)
      VALUES ($1,$2),($3,$4)`, [first, detailIds[0], last, detailIds[1]]);
    const splitPayment = (division) => ({ id_metodo_pago: 1, monto_recibido: 25, id_cuenta_division: division });
    const partial = await payAtRegister(id, key + '-primero', splitPayment(first));
    assert.equal(partial.status, 201, JSON.stringify(partial.body));
    assert.equal(partial.body.estado_pago, 'PENDIENTE_PAGO');
    assert.equal(partial.body.monto_pendiente, 25);
    assert.deepEqual(await productMovements(id), []);
    assert.equal(await stock(), initial);
    assert.equal((await query('SELECT validacion_pago_vence_at FROM pedidos WHERE id_pedido=$1', [id])).rows[0].validacion_pago_vence_at, null);
    const results = await Promise.all([
      payAtRegister(id, key + '-ultimo', splitPayment(last)),
      payAtRegister(id, key + '-ultimo', splitPayment(last))
    ]);
    assert.deepEqual(results.map(({ status }) => status), [201, 201], JSON.stringify(results));
    const [final, duplicate] = results.map(({ body }) => body);
    assert.equal(final.id_factura, duplicate.id_factura);
    assert.equal(results.filter(({ body }) => body.idempotent_replay).length, 1);
    assert.equal(final.estado_pago, 'PAGADO_CONFIRMADO');
    assert.equal(final.monto_pendiente, 0);
    const { rows: [state] } = await query(`SELECT replace(ep.descripcion, ' ', '_') AS estado, p.visible_en_cocina_at AS visible
      FROM pedidos p JOIN estados_pedido ep USING(id_estado_pedido) WHERE p.id_pedido=$1`, [id]);
    assert.deepEqual(state, { estado: 'LISTO_PARA_ENTREGA', visible: null });
    assert.equal((await payAtRegister(id, key + '-otra', splitPayment(last))).status, 409);
    assert.deepEqual((await registeredSale(id)).map(({ monto }) => monto), [25, 25]);
    assert.deepEqual((await productMovements(id)).map(({ id_detalle_pedido, cantidad }) => [id_detalle_pedido, cantidad]),
      detailIds.map((idDetalle) => [idDetalle, 1]));
    assert.equal(await stock(), initial - 2);
  });

  for (const [scenario, qty, items, traced, returns, expectedStatus] of [
    ['completo', 2, [product(2)], true, 0, 201],
    ['cantidad parcial', 1, [product(2)], true, 0, 409],
    ['línea faltante', 1, [product(1), { id_detalle_menu: 8, cantidad: 1 }], true, 0, 409],
    ['sin trazabilidad', 2, [product(2)], false, 0, 409],
    ['con reversión parcial', 2, [product(2)], true, 1, 409]
  ]) await t.test('el cobro respeta el movimiento previo: ' + scenario, async () => {
    await query('UPDATE productos_almacenes SET cantidad=12 WHERE id_producto=1 AND id_almacen=10');
    const key = 'pm-e14-mov-previo-' + (traced ? items.length + '-' + qty + '-' + returns : 'legacy');
    const id = await postProducts(key, { items });
    const detail = (await productDetails(id))[0];
    const { rows: [exit] } = await query(`INSERT INTO movimientos_inventario
      (tipo,cantidad,id_almacen,id_producto,id_detalle_pedido,origen_consumo,ref_origen,id_ref,id_pedido_trazabilidad)
      VALUES ('SALIDA',$1,10,1,$2,$3,'PEDIDO',$4,$5) RETURNING id_movimiento`,
    [qty, traced ? detail : null, traced ? 'PRODUCTO' : null, id, traced ? id : null]);
    if (returns) {
      await query(`INSERT INTO movimientos_inventario
        (tipo,cantidad,id_almacen,id_producto,id_detalle_pedido,origen_consumo,ref_origen,id_ref,
         id_pedido_trazabilidad,id_movimiento_origen)
        VALUES ('ENTRADA',$1,10,1,$2,'PRODUCTO','REVERSION_VENTA_INVENTARIO',-1,$3,$4)`,
      [returns, detail, id, exit.id_movimiento]);
    }
    const prior = await productMovements(id);
    const before = await stock();
    const payment = { id_metodo_pago: 1, monto_recibido: 50 };
    const paid = await payAtRegister(id, key + '-caja', payment);
    assert.equal(paid.status, expectedStatus, JSON.stringify(paid.body));
    if (expectedStatus === 409) {
      assert.equal(paid.body.code, 'VENTAS_INVENTARIO_PEDIDO_INCOMPLETO');
      assert.deepEqual(await registeredSale(id), []);
      const { rows: [control] } = await query(`SELECT monto_pendiente::float8 AS pendiente, id_factura
        FROM pedidos_pago_control WHERE id_pedido=$1`, [id]);
      assert.deepEqual(control, { pendiente: 50, id_factura: null });
    } else {
      assert.equal((await registeredSale(id)).length, 1);
    }
    assert.equal(await stock(), before);
    assert.deepEqual(await productMovements(id), prior);
  });

  await t.test('una falla de PostgreSQL al guardar el resultado revierte factura, cobro, movimiento y llave', async () => {
    const initial = await stock();
    const key = 'pm-e14-cobro-rollback';
    const id = await postProducts(key);
    // El UPDATE del resultado ocurre después de facturar, cobrar e insertar el movimiento.
    await query(`ALTER TABLE ventas_idempotency_keys
      ADD CONSTRAINT synthetic_no_payment_result CHECK (id_factura IS NULL) NOT VALID`);
    const payment = { id_metodo_pago: 1, monto_recibido: 50 };
    try {
      const failure = await payAtRegister(id, key + '-caja', payment);
      assert.equal(failure.status, 500, JSON.stringify(failure.body));
      assert.deepEqual(await productMovements(id), []);
      assert.equal(await stock(), initial);
      assert.deepEqual(await registeredSale(id), []);
      assert.equal((await query('SELECT 1 FROM facturas WHERE id_pedido=$1', [id])).rowCount, 0);
      assert.equal((await query('SELECT 1 FROM ventas_idempotency_keys WHERE idempotency_key=$1', [key + '-caja'])).rowCount, 0);
      assert.equal((await query('SELECT monto_pendiente::int AS pendiente FROM pedidos_pago_control WHERE id_pedido=$1', [id])).rows[0].pendiente, 50);
    } finally {
      await query('ALTER TABLE ventas_idempotency_keys DROP CONSTRAINT synthetic_no_payment_result');
    }
    const retry = await payAtRegister(id, key + '-caja', payment);
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    assert.equal((await productMovements(id)).length, 1);
  });

  await t.test('un faltante posterior a crear el pedido conserva el saldo negativo auditado en Caja', async () => {
    const key = 'pm-e14-faltante-caja';
    const id = await postProducts(key);
    await query('UPDATE productos_almacenes SET cantidad=1 WHERE id_producto=1 AND id_almacen=10');
    try {
      const sale = await payAtRegister(id, key + '-caja', { id_metodo_pago: 1, monto_recibido: 50 });
      assert.equal(sale.status, 201, JSON.stringify(sale.body));
      assert.equal(sale.body.warning.code, 'STOCK_INSUFICIENTE_PERMITIDO');
      const replay = await payAtRegister(id, key + '-caja', { id_metodo_pago: 1, monto_recibido: 50 });
      assert.deepEqual(replay.body.warning, sale.body.warning);
      const [movement] = await productMovements(id);
      assert.equal(movement.ref_origen, 'FALTANTE_COCINA');
      assert.equal(movement.saldo_despues, -1);
      assert.equal(await stock(), -1);
    } finally {
      await query('UPDATE productos_almacenes SET cantidad=12 WHERE id_producto=1 AND id_almacen=10');
    }
  });

  for (const { clientVersion, catalogFlag } of [
    { clientVersion: 'anterior', catalogFlag: '' },
    { clientVersion: 'actual', catalogFlag: '&confirmacion=1&_refresh=1' }
  ]) {
    await t.test('contrato HTTP del frontend ' + clientVersion + ' con el backend nuevo', async () => {
      const catalog = await request('/api/public-menu/catalogo?id_sucursal=1&tipo_pedido=pickup' + catalogFlag);
      assert.equal(catalog.status, 200);
      const { precio } = catalog.body.data.items.find((item) => item.id_detalle_menu === 7);
      const key = 'pm-e12-compat-' + clientVersion;
      const attempt = { id_sucursal: 1, idempotency_key: key };
      const body = { ...attempt, tipo_pedido: 'pickup', items: [product(1)], contacto: contact, pago: { metodo: 'caja' } };
      const created = await postJson('/api/public-menu/pedidos', { ...body, total: precio.final });
      assert.equal(created.status, 201);
      const id = created.body.data.id_pedido;
      assert.equal((await postJson('/api/public-menu/pedidos/recuperar', attempt)).body.data.id_pedido, id);
      assert.equal((await postJson('/api/public-menu/pedidos/cerrar-intento', attempt)).body.data.pedido.id_pedido, id);
      const rejectedAttempt = { ...attempt, idempotency_key: key + '-total' };
      const rejected = await postJson('/api/public-menu/pedidos', { ...body, ...rejectedAttempt, total: precio.final - 1 });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, 'PUBLIC_MENU_BAD_REQUEST');
      assert.equal((await postJson('/api/public-menu/pedidos/recuperar', rejectedAttempt)).status, 404);
      assert.equal((await postJson('/api/public-menu/pedidos/cerrar-intento', rejectedAttempt)).body.data.estado_intento, 'CERRADO');
    });
  }

  await t.test('el descuento real de Inventario bloquea al Landing concurrente y el trigger descuenta una sola vez', async () => {
    await query('UPDATE productos_almacenes SET cantidad=12 WHERE id_producto=1 AND id_almacen=10');
    const orderId = (await create('pm-e11-venta-competidora', { items: [product(9)], total: 225 })).id_pedido;
    const { rows: [detail] } = await query('SELECT id_detalle_pedido FROM detalle_pedido WHERE id_pedido=$1', [orderId]);
    const writer = await pool.connect();
    const payload = { id_sucursal: 1, id_pedido: orderId, items: [
      { tipo_item: 'PRODUCTO', id_item: 1, id_detalle_pedido: detail.id_detalle_pedido, cantidad: 9 }
    ] };
    let competing;
    try {
      await writer.query('BEGIN');
      const result = await validarYDescontarPedido(payload, { dbClient: writer });
      assert.equal(result.code, 'DESCUENTO_OK');
      const entered = Promise.withResolvers();
      competing = hooks.run({ before(sql) { if (sql.includes('FOR UPDATE OF pa')) entered.resolve(); } }, () =>
        create('pm-e11-landing-competidor')
      ).then(() => null, (error) => error);
      await Promise.race([entered.promise, competing.then((error) => { throw error || new Error('Faltó el bloqueo'); })]);
      await writer.query('COMMIT');
      assert.equal((await competing).publicOrderReview, 'STOCK_UNAVAILABLE');
      await assert.rejects(validarYDescontarPedido(payload), { code: 'PEDIDO_YA_DESCONTADO' });
      const stock = await query('SELECT cantidad FROM productos_almacenes WHERE id_producto=1 AND id_almacen=10');
      assert.equal(Number(stock.rows[0].cantidad), 3);
      assert.equal((await query('SELECT 1 FROM movimientos_inventario WHERE id_ref=$1', [orderId])).rowCount, 1);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
      if (competing) await competing;
    }
  });
});
