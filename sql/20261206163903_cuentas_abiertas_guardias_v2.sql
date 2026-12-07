-- QA Jonnys: segunda migracion aditiva. La v1 20261206161712 ya esta aplicada.
-- La clave idempotente es global: sucursal, actor, sesion, operacion, cuenta y
-- payload canonico se comparan en la aplicacion tras el conflicto unico.
ALTER TABLE public.cuentas_abiertas_operaciones
  DROP CONSTRAINT cuentas_abiertas_operacion_scope_uk;
ALTER TABLE public.cuentas_abiertas_operaciones
  ADD CONSTRAINT cuentas_abiertas_operacion_key_uk UNIQUE (idempotency_key);

-- Avanzar Cocina, entregar o marcar no entregado conserva la deuda. Solo una
-- reversion consolidada, con cuenta cerrada, puede cancelar el pedido.
CREATE FUNCTION public.fn_cuentas_abiertas_guard_cancelacion_pedido()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_estado text; v_cuenta_estado text;
BEGIN
  IF OLD.id_cuenta_abierta IS NULL OR NEW.id_estado_pedido IS NOT DISTINCT FROM OLD.id_estado_pedido THEN
    RETURN NEW;
  END IF;
  SELECT upper(trim(descripcion)) INTO v_estado
    FROM public.estados_pedido WHERE id_estado_pedido = NEW.id_estado_pedido;
  IF v_estado ~ '(CANCEL|ANUL)' THEN
    SELECT estado INTO v_cuenta_estado FROM public.cuentas_abiertas
      WHERE id_cuenta_abierta = OLD.id_cuenta_abierta;
    IF current_setting('jonnys.cuenta_reversion_id', true) IS DISTINCT FROM OLD.id_cuenta_abierta::text
       OR v_cuenta_estado IS DISTINCT FROM 'CERRADA'
       OR NEW.estado_pago IS DISTINCT FROM 'PAGO_ANULADO' THEN
      RAISE EXCEPTION 'CUENTA_CANCELACION_REQUIERE_REVERSION' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_cuentas_abiertas_guard_cancelacion_pedido
  BEFORE UPDATE OF id_estado_pedido ON public.pedidos FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_cancelacion_pedido();

-- V1 agrega consumos creando un pedido nuevo; no reescribe lineas confirmadas.
CREATE FUNCTION public.fn_cuentas_abiertas_guard_detalle_pedido()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_old_pedido integer; v_new_pedido integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_old_pedido := OLD.id_pedido; END IF;
  IF TG_OP <> 'DELETE' THEN v_new_pedido := NEW.id_pedido; END IF;
  IF EXISTS (
    SELECT 1 FROM public.pedidos p
     WHERE p.id_pedido IN (v_old_pedido, v_new_pedido)
       AND p.id_cuenta_abierta IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'CUENTA_CONSUMO_CONFIRMADO_NO_EDITABLE' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_cuentas_abiertas_guard_detalle_pedido
  BEFORE INSERT OR UPDATE OR DELETE ON public.detalle_pedido FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_detalle_pedido();

CREATE FUNCTION public.fn_cuentas_abiertas_guard_detalle_extra()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_old_detalle integer; v_new_detalle integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_old_detalle := OLD.id_detalle_pedido; END IF;
  IF TG_OP <> 'DELETE' THEN v_new_detalle := NEW.id_detalle_pedido; END IF;
  IF EXISTS (
    SELECT 1 FROM public.detalle_pedido dp
      JOIN public.pedidos p ON p.id_pedido = dp.id_pedido
     WHERE dp.id_detalle_pedido IN (v_old_detalle, v_new_detalle)
       AND p.id_cuenta_abierta IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'CUENTA_CONSUMO_CONFIRMADO_NO_EDITABLE' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_cuentas_abiertas_guard_detalle_extra
  BEFORE INSERT OR UPDATE OR DELETE ON public.detalle_pedido_extras FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_detalle_extra();

CREATE FUNCTION public.fn_cuentas_abiertas_guard_descuento()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.detalle_pedido dp
      JOIN public.pedidos p ON p.id_pedido = dp.id_pedido
     WHERE dp.id_descuento = OLD.id_descuento AND p.id_cuenta_abierta IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM public.detalle_facturas df
      JOIN public.facturas f ON f.id_factura = df.id_factura
     WHERE df.id_descuento = OLD.id_descuento AND f.id_cuenta_abierta IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'CUENTA_CONSUMO_CONFIRMADO_NO_EDITABLE' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_cuentas_abiertas_guard_descuento
  BEFORE UPDATE OR DELETE ON public.descuentos FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_descuento();

-- La factura consolidada se escribe una sola vez durante el cierre. Las
-- reversiones trazables escriben sus propias tablas y no alteran el snapshot.
CREATE FUNCTION public.fn_cuentas_abiertas_guard_factura_snapshot()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_cuenta bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_cuenta := OLD.id_cuenta_abierta; END IF;
  IF TG_OP <> 'DELETE' THEN v_cuenta := COALESCE(v_cuenta, NEW.id_cuenta_abierta); END IF;
  IF v_cuenta IS NOT NULL
     AND current_setting('jonnys.cuenta_cierre_id', true) IS DISTINCT FROM v_cuenta::text THEN
    RAISE EXCEPTION 'CUENTA_FACTURA_CONSOLIDADA_NO_EDITABLE' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_cuentas_abiertas_guard_factura_snapshot
  BEFORE INSERT OR UPDATE OR DELETE ON public.facturas FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_factura_snapshot();

CREATE FUNCTION public.fn_cuentas_abiertas_guard_factura_hijos()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_old_factura integer; v_new_factura integer; v_cuenta bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_old_factura := OLD.id_factura; END IF;
  IF TG_OP <> 'DELETE' THEN v_new_factura := NEW.id_factura; END IF;
  SELECT f.id_cuenta_abierta INTO v_cuenta FROM public.facturas f
    WHERE f.id_factura IN (v_old_factura, v_new_factura)
      AND f.id_cuenta_abierta IS NOT NULL LIMIT 1;
  IF v_cuenta IS NOT NULL
     AND current_setting('jonnys.cuenta_cierre_id', true) IS DISTINCT FROM v_cuenta::text THEN
    RAISE EXCEPTION 'CUENTA_FACTURA_CONSOLIDADA_NO_EDITABLE' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_cuentas_abiertas_guard_factura_detalle
  BEFORE INSERT OR UPDATE OR DELETE ON public.detalle_facturas FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_factura_hijos();
CREATE TRIGGER trg_cuentas_abiertas_guard_factura_cobro
  BEFORE INSERT OR UPDATE OR DELETE ON public.facturas_cobros FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_factura_hijos();
