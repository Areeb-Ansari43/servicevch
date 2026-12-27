-- Teya card machine link (POSLink): the paired machine and a log of every card payment.
-- Run in the Supabase SQL Editor: paste the whole file, then Run. Safe to run again.
--
-- Both tables have row level security ON and no policies, so only the server (service role)
-- can read or write them. The store's Teya client secret is stored encrypted by the server.

DO $teya$
BEGIN
  CREATE TABLE IF NOT EXISTS public.teya_connections (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    label text,
    store_id text NOT NULL,
    terminal_id text NOT NULL,
    client_id text NOT NULL,
    client_secret_enc text NOT NULL,
    scopes text[] NOT NULL DEFAULT '{}',
    environment text NOT NULL DEFAULT 'staging',
    active boolean NOT NULL DEFAULT true,
    paired_by text,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  ALTER TABLE public.teya_connections ENABLE ROW LEVEL SECURITY;

  CREATE TABLE IF NOT EXISTS public.teya_payments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    connection_id uuid REFERENCES public.teya_connections(id) ON DELETE SET NULL,
    payment_request_id text UNIQUE,
    merchant_reference text NOT NULL,
    driver_id uuid REFERENCES public.driver_tracks(id) ON DELETE SET NULL,
    driver_name text,
    description text,
    amount_pence integer NOT NULL CHECK (amount_pence > 0),
    currency text NOT NULL DEFAULT 'GBP',
    status text NOT NULL DEFAULT 'NEW',
    progress_status text,
    status_reason text,
    card_brand text,
    card_last4 text,
    auth_code text,
    gateway_payment_id text,
    applied_at timestamptz,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  ALTER TABLE public.teya_payments ENABLE ROW LEVEL SECURITY;
  CREATE INDEX IF NOT EXISTS teya_payments_created_idx ON public.teya_payments (created_at DESC);
  CREATE INDEX IF NOT EXISTS teya_payments_driver_idx ON public.teya_payments (driver_id);
END
$teya$;

SELECT
  (SELECT count(*) FROM public.teya_connections WHERE active) AS paired_card_machines,
  (SELECT count(*) FROM public.teya_payments) AS card_payments_logged;
