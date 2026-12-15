-- Migration 016: Links de Pagamento Personalizados (Checkout Transparente Mercado Pago + Repasse de Taxas)

CREATE TABLE IF NOT EXISTS clinic_mercadopago_fee_settings (
  clinic_id TEXT PRIMARY KEY,
  pix_fee_percent DOUBLE PRECISION NOT NULL DEFAULT 0.99,
  card_fee_percent DOUBLE PRECISION NOT NULL DEFAULT 4.98,
  pass_fees_default INTEGER NOT NULL DEFAULT 1 CHECK (pass_fees_default IN (0, 1)),
  installment_extra_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_links (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  client_id TEXT,
  source_payment_id TEXT,
  allow_pix INTEGER NOT NULL DEFAULT 1 CHECK (allow_pix IN (0, 1)),
  allow_card INTEGER NOT NULL DEFAULT 1 CHECK (allow_card IN (0, 1)),
  allow_installments INTEGER NOT NULL DEFAULT 1 CHECK (allow_installments IN (0, 1)),
  max_installments INTEGER NOT NULL DEFAULT 12 CHECK (max_installments BETWEEN 1 AND 12),
  pass_fees_to_customer INTEGER NOT NULL DEFAULT 1 CHECK (pass_fees_to_customer IN (0, 1)),
  pix_fee_percent DOUBLE PRECISION NOT NULL DEFAULT 0.99,
  card_fee_percent DOUBLE PRECISION NOT NULL DEFAULT 4.98,
  single_use INTEGER NOT NULL DEFAULT 1 CHECK (single_use IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo', 'pausado', 'pago', 'cancelado')),
  paid_count INTEGER NOT NULL DEFAULT 0,
  total_received_cents INTEGER NOT NULL DEFAULT 0,
  last_paid_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_links_clinic ON payment_links(clinic_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_links_slug ON payment_links(slug);

CREATE TABLE IF NOT EXISTS payment_link_orders (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL,
  payment_link_id TEXT NOT NULL REFERENCES payment_links(id) ON DELETE CASCADE,
  payment_id TEXT,
  client_id TEXT,
  method TEXT NOT NULL,
  installments INTEGER NOT NULL DEFAULT 1,
  base_amount_cents INTEGER NOT NULL,
  fee_amount_cents INTEGER NOT NULL DEFAULT 0,
  charged_amount_cents INTEGER NOT NULL,
  total_with_installments_cents INTEGER,
  payer_name TEXT NOT NULL,
  payer_cpf TEXT NOT NULL,
  payer_email TEXT,
  payer_phone TEXT,
  mp_payment_id TEXT,
  mp_payment_method_id TEXT,
  mp_status TEXT NOT NULL DEFAULT 'pending',
  mp_status_detail TEXT,
  qr_code TEXT,
  qr_code_base64 TEXT,
  ticket_url TEXT,
  expires_at TEXT,
  paid_at TEXT,
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)),
  raw_response_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plo_link ON payment_link_orders(payment_link_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plo_mp_payment_id ON payment_link_orders(mp_payment_id);

INSERT INTO schema_migrations (version) VALUES ('016_payment_links');
