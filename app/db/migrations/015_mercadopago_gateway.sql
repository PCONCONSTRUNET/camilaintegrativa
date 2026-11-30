-- Migration 015: Integração OAuth e Gateway Mercado Pago (PIX + Checkout Pro Cartão)

CREATE TABLE IF NOT EXISTS clinic_mercadopago_connections (
  clinic_id TEXT PRIMARY KEY,
  connected INTEGER NOT NULL DEFAULT 0 CHECK (connected IN (0, 1)),
  mp_user_id TEXT,
  mp_nickname TEXT,
  mp_email TEXT,
  mp_first_name TEXT,
  mp_last_name TEXT,
  mp_public_key TEXT,
  access_token_enc TEXT,
  refresh_token_enc TEXT,
  token_type TEXT,
  scope TEXT,
  expires_at TEXT,
  live_mode INTEGER NOT NULL DEFAULT 1,
  connected_at TEXT,
  disconnected_at TEXT,
  last_webhook_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mercadopago_payment_orders (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  client_id TEXT,
  appointment_id TEXT,
  group_enrollment_id TEXT,
  method TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  mp_payment_id TEXT,
  mp_preference_id TEXT,
  mp_status TEXT NOT NULL DEFAULT 'pending',
  mp_status_detail TEXT,
  qr_code TEXT,
  qr_code_base64 TEXT,
  ticket_url TEXT,
  init_point TEXT,
  expires_at TEXT,
  paid_at TEXT,
  raw_status_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mp_orders_payment_id ON mercadopago_payment_orders(payment_id);
CREATE INDEX IF NOT EXISTS idx_mp_orders_mp_payment_id ON mercadopago_payment_orders(mp_payment_id);
CREATE INDEX IF NOT EXISTS idx_mp_orders_preference_id ON mercadopago_payment_orders(mp_preference_id);

INSERT INTO schema_migrations (version) VALUES ('015_mercadopago_gateway');
