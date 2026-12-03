BEGIN;

CREATE TABLE IF NOT EXISTS public.public_menu_intentos_cerrados (
  id_cliente integer NOT NULL CHECK (id_cliente > 0),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[a-z0-9:_-]{12,120}$'),
  cerrado_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT public_menu_intentos_cerrados_cliente_llave_key UNIQUE (id_cliente, idempotency_key)
);

ALTER TABLE public.public_menu_intentos_cerrados ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.public_menu_intentos_cerrados FROM PUBLIC;

DO $$
BEGIN
  IF to_regrole('anon') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.public_menu_intentos_cerrados FROM anon;
  END IF;
  IF to_regrole('authenticated') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.public_menu_intentos_cerrados FROM authenticated;
  END IF;
  IF to_regrole('service_role') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.public_menu_intentos_cerrados FROM service_role;
  END IF;
END;
$$;

COMMIT;
