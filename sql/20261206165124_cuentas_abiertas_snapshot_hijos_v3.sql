-- QA Jonnys: protege tambien los hijos de cada linea fiscal de cuenta.
-- El cierre inserta origen y extras con jonnys.cuenta_cierre_id en su transaccion.
-- La reversion lee estos snapshots, pero escribe sus propias tablas.
CREATE FUNCTION public.fn_cuentas_abiertas_guard_factura_linea_hijos()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_old_detalle integer; v_new_detalle integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_old_detalle := OLD.id_detalle_factura; END IF;
  IF TG_OP <> 'DELETE' THEN v_new_detalle := NEW.id_detalle_factura; END IF;
  IF EXISTS (
    SELECT 1 FROM public.detalle_facturas df
      JOIN public.facturas f ON f.id_factura = df.id_factura
     WHERE df.id_detalle_factura IN (v_old_detalle, v_new_detalle)
       AND f.id_cuenta_abierta IS NOT NULL
       AND current_setting('jonnys.cuenta_cierre_id', true) IS DISTINCT FROM f.id_cuenta_abierta::text
  ) THEN
    RAISE EXCEPTION 'CUENTA_FACTURA_CONSOLIDADA_NO_EDITABLE' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_cuentas_abiertas_guard_factura_extra
  BEFORE INSERT OR UPDATE OR DELETE ON public.detalle_factura_extras FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_factura_linea_hijos();
CREATE TRIGGER trg_cuentas_abiertas_guard_factura_origen
  BEFORE INSERT OR UPDATE OR DELETE ON public.detalle_facturas_origen FOR EACH ROW
  EXECUTE FUNCTION public.fn_cuentas_abiertas_guard_factura_linea_hijos();
