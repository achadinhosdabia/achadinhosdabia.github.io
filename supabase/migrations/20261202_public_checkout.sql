BEGIN;

GRANT EXECUTE ON FUNCTION public.reserve_order_stock(uuid,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_order_stock(uuid) TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.order_stock_reservations TO service_role;
GRANT USAGE ON SEQUENCE public.store_order_number_seq TO service_role;

CREATE TABLE public.public_checkout_requests (
  request_key uuid PRIMARY KEY,
  payload_hash text NOT NULL,
  challenge_hash text NOT NULL UNIQUE,
  order_id uuid NOT NULL UNIQUE REFERENCES public.orders(id),
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.public_checkout_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.public_checkout_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.public_checkout_requests TO service_role;
CREATE INDEX public_checkout_requests_created_at ON public.public_checkout_requests (created_at);

CREATE FUNCTION public.submit_public_checkout(
  p_request_key uuid, p_payload_hash text, p_customer jsonb DEFAULT NULL,
  p_items jsonb DEFAULT NULL, p_shipping jsonb DEFAULT NULL,
  p_subtotal numeric DEFAULT NULL, p_challenge_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE
  v_saved record;
  v_count integer;
  v_order jsonb;
  v_order_id uuid;
  v_expires timestamptz;
BEGIN
  IF p_request_key IS NULL OR p_payload_hash IS NULL OR p_payload_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Identificador do checkout invalido';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(83027, pg_catalog.hashtext(p_request_key::text));
  SELECT payload_hash, response INTO v_saved
    FROM public.public_checkout_requests WHERE request_key = p_request_key;
  IF FOUND THEN
    IF v_saved.payload_hash <> p_payload_hash THEN
      RETURN pg_catalog.jsonb_build_object('status', 'conflict');
    END IF;
    RETURN v_saved.response;
  END IF;
  IF p_shipping IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_challenge_hash IS NULL OR p_challenge_hash !~ '^[0-9a-f]{64}$'
     OR p_subtotal IS NULL OR p_items IS NULL OR p_customer->>'cpf' IS NULL
     OR COALESCE((SELECT sum((item->>'quantity')::integer)
                   FROM pg_catalog.jsonb_array_elements(p_items) item), 0)
         NOT BETWEEN 1 AND 5 THEN
    RAISE EXCEPTION 'Dados do checkout publico invalidos';
  END IF;

  -- Serialize the admission checks across Edge Function instances.
  PERFORM pg_catalog.pg_advisory_xact_lock(83028, 1);
  IF EXISTS (SELECT 1 FROM public.public_checkout_requests WHERE challenge_hash = p_challenge_hash) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'challenge_used');
  END IF;
  SELECT count(*) INTO v_count FROM public.public_checkout_requests
    WHERE created_at > now() - interval '10 minutes';
  IF v_count >= 10 OR EXISTS (
    SELECT 1 FROM public.public_checkout_requests r JOIN public.orders o ON o.id = r.order_id
    WHERE o.customer_cpf = p_customer->>'cpf'
      AND (r.created_at > now() - interval '30 minutes'
           OR (o.payment_status = 'pending' AND o.order_status = 'pending_payment'))
  ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'limited');
  END IF;
  SELECT count(*) INTO v_count
    FROM public.public_checkout_requests r JOIN public.orders o ON o.id = r.order_id
    WHERE o.payment_status = 'pending' AND o.order_status = 'pending_payment';
  IF v_count >= 15 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'limited');
  END IF;
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT (item->>'product_id')::uuid AS product_id, sum((item->>'quantity')::integer) AS quantity
      FROM pg_catalog.jsonb_array_elements(p_items) item
      GROUP BY 1
    ) requested
    WHERE requested.quantity + COALESCE((
      SELECT sum(s.quantity)
      FROM public.order_stock_reservations s
      JOIN public.public_checkout_requests r ON r.order_id = s.order_id
      JOIN public.orders o ON o.id = r.order_id
      WHERE s.product_id = requested.product_id AND s.released_at IS NULL
        AND o.payment_status = 'pending' AND o.order_status = 'pending_payment'
    ), 0) > 5
  ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'limited');
  END IF;

  v_order := public.create_store_order(p_customer, p_items, p_shipping, 'pix_whatsapp');
  IF (v_order->>'subtotal')::numeric IS DISTINCT FROM p_subtotal THEN
    -- Raising also rolls back the inventory reservation and order.
    RAISE EXCEPTION 'Subtotal alterado';
  END IF;
  v_order_id := (v_order->>'order_id')::uuid;
  v_expires := now() + interval '30 minutes';
  UPDATE public.orders SET payment_expires_at = v_expires WHERE id = v_order_id;
  v_order := (v_order - 'order_id') ||
    pg_catalog.jsonb_build_object('payment_expires_at', v_expires);
  INSERT INTO public.public_checkout_requests (request_key, payload_hash, challenge_hash, order_id, response)
  VALUES (p_request_key, p_payload_hash, p_challenge_hash, v_order_id, v_order);
  RETURN v_order;
END;
$$;
REVOKE ALL ON FUNCTION public.submit_public_checkout(uuid,text,jsonb,jsonb,jsonb,numeric,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_public_checkout(uuid,text,jsonb,jsonb,jsonb,numeric,text)
  TO service_role;

-- Exclude linked orders before LIMIT so they cannot starve the expiration batch.
CREATE OR REPLACE FUNCTION public.expire_unpaid_store_orders(p_limit integer DEFAULT 100)
RETURNS integer
LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE
  v_order_id uuid;
  v_count integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'Limite invalido';
  END IF;
  FOR v_order_id IN
    SELECT o.id FROM public.orders o
    WHERE o.payment_status = 'pending' AND o.order_status = 'pending_payment'
      AND o.payment_expires_at <= now()
      AND NOT EXISTS (SELECT 1 FROM public.mp_order_links l WHERE l.store_order_id = o.id)
    ORDER BY o.payment_expires_at, o.id
    LIMIT p_limit
    FOR UPDATE OF o SKIP LOCKED
  LOOP
    -- The link insertion trigger locks the same order. Recheck after obtaining that lock.
    UPDATE public.orders o
    SET payment_status = 'cancelled', order_status = 'cancelled',
        cancelled_at = now(), cancellation_reason = 'Prazo de pagamento encerrado'
    WHERE o.id = v_order_id AND o.payment_status = 'pending' AND o.order_status = 'pending_payment'
      AND NOT EXISTS (SELECT 1 FROM public.mp_order_links l WHERE l.store_order_id = o.id);
    IF FOUND THEN
      PERFORM public.release_order_stock(v_order_id);
      INSERT INTO public.order_status_history (order_id, previous_status, new_status, notes)
      VALUES (v_order_id, 'pending_payment', 'cancelled', 'Cancelamento automatico por vencimento do prazo de pagamento');
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.expire_unpaid_store_orders(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_unpaid_store_orders(integer) TO service_role;

COMMIT;
