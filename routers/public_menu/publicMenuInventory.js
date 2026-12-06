import { resolvePedidoConsumo } from '../../services/pedidoConsumoResolver.js';
import { validarStockConBloqueo } from '../../services/inventarioStockValidator.js';
import { buildSalsaConsumptionItemsFromPedidoDetails } from '../../services/salsasPedidoSnapshotService.js';
import { fetchVentaGlobalExtrasCatalog, resolveExtrasInventory } from '../ventas/services/extrasInventoryService.js';
import {
  buildSalsaConsumptionSnapshot,
  fetchSalsaInventoryRows,
  resolveSalsasInventory
} from '../ventas/services/salsasInventoryService.js';
import { buildPublicOrderReviewError } from './publicMenuResponse.js';
import { canStorePublicOrderConfiguration } from './publicMenuQueries.js';

const inventoryUnavailable = () => buildPublicOrderReviewError(
  'STOCK_UNAVAILABLE',
  'La sucursal no tiene disponibilidad para toda la cantidad y configuración solicitadas. Revisa tu carrito.'
);

const attachSelectedSauceSnapshots = async ({ client, idSucursal, lines }) => {
  const salsaIds = lines.flatMap(({ configuracion_menu: config }) =>
    config.salsas_por_unidad.map(({ id_salsa }) => id_salsa));
  if (!salsaIds.length) return;

  const rows = await fetchSalsaInventoryRows({ queryRunner: client, salsaIds, idSucursal });
  const resolved = await resolveSalsasInventory({ queryRunner: client, salsas: rows, idSucursal });
  const inventoryById = new Map(resolved.map((inventory) => [Number(inventory.id_salsa), inventory]));

  for (const line of lines) {
    for (const selection of line.configuracion_menu.salsas_por_unidad) {
      const inventory = inventoryById.get(selection.id_salsa);
      if (!inventory?.disponible || !inventory.inventario_configurado) throw inventoryUnavailable();
      // La selección pública ya corresponde al total de porciones de la línea.
      selection.inventario = buildSalsaConsumptionSnapshot(inventory, selection.cantidad);
    }
  }
};

const resolveSelectedExtras = async ({ client, idSucursal, lines }) => {
  const extraIds = [...new Set(lines.flatMap(({ configuracion_menu: config }) =>
    config.extras.map(({ id_extra }) => Number(id_extra))))];
  if (!extraIds.length) return new Map();
  if (extraIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw inventoryUnavailable();

  const extras = await fetchVentaGlobalExtrasCatalog({ queryRunner: client, idSucursal, extraIds });
  const resolved = await resolveExtrasInventory({ queryRunner: client, extras, idSucursal });
  return new Map(resolved.map((extra) => [extra.id_extra, extra]));
};

export const validatePublicOrderInventory = async ({ client, idSucursal, lines }) => {
  if (lines.some(({ configuracion_menu: config }) => config.extras.length || config.salsas_por_unidad.length) &&
      !await canStorePublicOrderConfiguration(client)) {
    throw buildPublicOrderReviewError(
      'CATALOG_CHANGED',
      'La sucursal no puede registrar los extras o salsas seleccionados. Revisa la configuración de tu pedido.'
    );
  }

  // Resolver extras y salsas en unidades base antes de que Inventario bloquee el consumo agregado.
  await attachSelectedSauceSnapshots({ client, idSucursal, lines });
  const resolvedExtras = await resolveSelectedExtras({ client, idSucursal, lines });

  const details = lines.map((line, index) => ({ ...line, id_detalle_pedido: index + 1 }));
  const { items: sauceItems, errors } = buildSalsaConsumptionItemsFromPedidoDetails(details);
  if (errors.length) throw inventoryUnavailable();

  const items = [...sauceItems];
  const extraWarehouses = new Map();
  for (const line of details) {
    const idItem = line.tipo_item === 'PRODUCTO' ? line.id_producto : line.id_receta;
    if (!idItem) throw inventoryUnavailable();
    items.push({
      tipo_item: line.tipo_item, id_item: idItem, cantidad: line.cantidad, id_detalle_pedido: line.id_detalle_pedido
    });

    for (const extra of line.configuracion_menu.extras) {
      const idExtra = Number(extra.id_extra);
      const inventory = resolvedExtras.get(idExtra);
      if (!inventory?.disponible || !inventory.inventario_configurado) throw inventoryUnavailable();
      const idInsumo = inventory.id_insumo_maestro || inventory.id_insumo_legacy;
      const previousWarehouse = extraWarehouses.get(idInsumo);
      if (previousWarehouse && previousWarehouse !== inventory.id_almacen) throw inventoryUnavailable();
      extraWarehouses.set(idInsumo, inventory.id_almacen);
      // Cocina ya consume estos campos del snapshot en configuracion_menu.
      Object.assign(extra, {
        id_insumo: idInsumo,
        cant: inventory.cantidad_consumo_base,
        id_unidad_medida: inventory.id_unidad_base
      });
      items.push({
        ...extra, tipo_item: 'EXTRA', id_item: idExtra, id_extra: idExtra, id_detalle_pedido: line.id_detalle_pedido
      });
    }
  }

  const { faltantes, consumo, insumoWarehouseById } = await resolvePedidoConsumo({ client, items });
  if (faltantes.length) throw inventoryUnavailable();
  for (const [idInsumo, idAlmacen] of extraWarehouses) {
    const sauceWarehouse = insumoWarehouseById.get(idInsumo);
    if (sauceWarehouse && sauceWarehouse !== idAlmacen) throw inventoryUnavailable();
    insumoWarehouseById.set(idInsumo, idAlmacen);
  }
  let stock;
  try {
    stock = await validarStockConBloqueo({
      client,
      idSucursal,
      productoQtyMap: consumo.productoQtyMap,
      insumoQtyMap: consumo.insumoQtyMap,
      expectedInsumoWarehouseById: insumoWarehouseById
    });
  } catch (error) {
    if (!consumo.productoQtyMap.size || error?.code !== '0A000' || error.routine !== 'make_outerjoininfo') throw error;
    throw buildPublicOrderReviewError(
      'CHECKOUT_UNAVAILABLE',
      'El inventario de un producto del carrito no puede verificarse en esta sucursal. Revisa tu carrito.'
    );
  }
  if (stock.faltantes.length) throw inventoryUnavailable();
};
