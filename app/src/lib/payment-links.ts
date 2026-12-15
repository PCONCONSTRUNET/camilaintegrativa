import 'server-only';

import { randomBytes, randomUUID } from 'node:crypto';
import { getDatabase, IDS } from '@/lib/db';
import { recordAuditLog } from '@/lib/audit';
import { notifyAdminConfirmedPayment } from '@/lib/admin-push-alerts';
import { triggerPaymentIdentifiedReminder } from '@/lib/whatsapp-reminders';
import {
  getMercadoPagoPublicKey,
  getMercadoPagoPublicStatus,
  getMercadoPagoWebhookUrl,
  mapMpMethodToClinicMethod,
  mpFetchJson,
  type MpPaymentPayload,
  sanitizeEmail,
  splitFullName,
} from '@/lib/mercadopago';
import {
  calculateGrossAmountCents,
  cleanDigits,
  DEFAULT_MERCADOPAGO_FEES,
  type InstallmentPlanOption,
  isValidCpf,
  maskCpfPrivacy,
  type MercadoPagoFeeSettings,
  type PaymentLinkItem,
  type PaymentLinkOrderItem,
  type PublicPaymentLinkData,
  translateMercadoPagoStatusDetail,
} from '@/lib/payment-fees';

let linkTablesInitialized = false;

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS clinic_mercadopago_fee_settings (
    clinic_id TEXT PRIMARY KEY,
    pix_fee_percent DOUBLE PRECISION NOT NULL DEFAULT 0.99,
    card_fee_percent DOUBLE PRECISION NOT NULL DEFAULT 4.98,
    pass_fees_default INTEGER NOT NULL DEFAULT 1 CHECK (pass_fees_default IN (0, 1)),
    installment_extra_json TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS payment_links (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_payment_links_clinic ON payment_links(clinic_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_payment_links_slug ON payment_links(slug)`,
  `CREATE TABLE IF NOT EXISTS payment_link_orders (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_plo_link ON payment_link_orders(payment_link_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_plo_mp_payment_id ON payment_link_orders(mp_payment_id)`,
];

export async function ensurePaymentLinkTables(): Promise<void> {
  if (linkTablesInitialized) return;
  try {
    const db = getDatabase();
    for (const sql of DDL_STATEMENTS) {
      await db.exec(sql);
    }
    linkTablesInitialized = true;
  } catch (err) {
    console.error('[payment-links] Erro ao garantir tabelas:', err);
  }
}

export async function getMercadoPagoFeeSettings(): Promise<MercadoPagoFeeSettings> {
  await ensurePaymentLinkTables();
  try {
    const db = getDatabase();
    const row = (await db
      .prepare(
        `SELECT pix_fee_percent, card_fee_percent, pass_fees_default, installment_extra_json, updated_at
         FROM clinic_mercadopago_fee_settings
         WHERE clinic_id = ?`
      )
      .get(IDS.clinic)) as
      | {
          pix_fee_percent: number;
          card_fee_percent: number;
          pass_fees_default: number;
          installment_extra_json: string | null;
          updated_at: string | null;
        }
      | undefined;

    if (!row) return { ...DEFAULT_MERCADOPAGO_FEES };

    let parsedExtra: Record<string, number> | null = null;
    if (row.installment_extra_json) {
      try {
        parsedExtra = JSON.parse(row.installment_extra_json) as Record<string, number>;
      } catch {
        parsedExtra = null;
      }
    }

    return {
      pixFeePercent: Number(row.pix_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.pixFeePercent),
      cardFeePercent: Number(row.card_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.cardFeePercent),
      passFeesDefault: Number(row.pass_fees_default ?? 1) === 1,
      installmentExtraRates: parsedExtra,
      updatedAt: row.updated_at ?? null,
    };
  } catch {
    return { ...DEFAULT_MERCADOPAGO_FEES };
  }
}

export async function saveMercadoPagoFeeSettings(
  input: {
    pixFeePercent: number;
    cardFeePercent: number;
    passFeesDefault: boolean;
    installmentExtraRates?: Record<string, number> | null;
  },
  actorUserId?: string
): Promise<MercadoPagoFeeSettings> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const nowIso = new Date().toISOString();

  const pixFee = Math.max(0, Math.min(25, Number(input.pixFeePercent) || 0));
  const cardFee = Math.max(0, Math.min(35, Number(input.cardFeePercent) || 0));
  const passDefault = input.passFeesDefault ? 1 : 0;
  const extraJson = input.installmentExtraRates ? JSON.stringify(input.installmentExtraRates) : null;

  await db
    .prepare(
      `INSERT INTO clinic_mercadopago_fee_settings (
        clinic_id, pix_fee_percent, card_fee_percent, pass_fees_default, installment_extra_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(clinic_id) DO UPDATE SET
        pix_fee_percent = excluded.pix_fee_percent,
        card_fee_percent = excluded.card_fee_percent,
        pass_fees_default = excluded.pass_fees_default,
        installment_extra_json = excluded.installment_extra_json,
        updated_at = excluded.updated_at`
    )
    .run(IDS.clinic, pixFee, cardFee, passDefault, extraJson, nowIso);

  await recordAuditLog({
    clinicId: IDS.clinic,
    actorType: 'admin',
    actorId: actorUserId || null,
    actorName: 'Administração',
    category: 'financeiro',
    action: 'atualizar_taxas_mercadopago',
    title: 'Taxas do Mercado Pago Atualizadas',
    description: `Configuração salva: PIX ${pixFee.toFixed(2)}% | Cartão 1x ${cardFee.toFixed(2)}% | Repasse padrão: ${passDefault ? 'Ativado' : 'Desativado'}.`,
    severity: 'info',
  }).catch(() => null);

  return getMercadoPagoFeeSettings();
}

type PaymentLinkDbRow = {
  id: string;
  clinic_id: string;
  slug: string;
  title: string;
  description: string | null;
  amount_cents: number;
  client_id: string | null;
  client_name?: string | null;
  source_payment_id: string | null;
  allow_pix: number;
  allow_card: number;
  allow_installments: number;
  max_installments: number;
  pass_fees_to_customer: number;
  pix_fee_percent: number;
  card_fee_percent: number;
  single_use: number;
  status: string;
  paid_count: number;
  total_received_cents: number;
  last_paid_at: string | null;
  created_at: string;
  updated_at: string;
};

type PaymentLinkOrderDbRow = {
  id: string;
  clinic_id: string;
  payment_link_id: string;
  payment_id: string | null;
  client_id: string | null;
  method: string;
  installments: number;
  base_amount_cents: number;
  fee_amount_cents: number;
  charged_amount_cents: number;
  total_with_installments_cents: number | null;
  payer_name: string;
  payer_cpf: string;
  payer_email: string | null;
  payer_phone: string | null;
  mp_payment_id: string | null;
  mp_payment_method_id: string | null;
  mp_status: string;
  mp_status_detail: string | null;
  qr_code: string | null;
  qr_code_base64: string | null;
  ticket_url: string | null;
  expires_at: string | null;
  paid_at: string | null;
  settled: number;
  created_at: string;
};

function mapOrderRow(row: PaymentLinkOrderDbRow): PaymentLinkOrderItem {
  return {
    id: String(row.id),
    paymentLinkId: String(row.payment_link_id),
    paymentId: row.payment_id ? String(row.payment_id) : null,
    clientId: row.client_id ? String(row.client_id) : null,
    method: String(row.method),
    installments: Number(row.installments ?? 1),
    baseAmountCents: Number(row.base_amount_cents ?? 0),
    feeAmountCents: Number(row.fee_amount_cents ?? 0),
    chargedAmountCents: Number(row.charged_amount_cents ?? 0),
    totalWithInstallmentsCents:
      row.total_with_installments_cents != null ? Number(row.total_with_installments_cents) : null,
    payerName: String(row.payer_name),
    payerCpf: String(row.payer_cpf),
    payerEmail: row.payer_email ? String(row.payer_email) : null,
    payerPhone: row.payer_phone ? String(row.payer_phone) : null,
    mpPaymentId: row.mp_payment_id ? String(row.mp_payment_id) : null,
    mpPaymentMethodId: row.mp_payment_method_id ? String(row.mp_payment_method_id) : null,
    mpStatus: String(row.mp_status),
    mpStatusDetail: row.mp_status_detail ? String(row.mp_status_detail) : null,
    paidAt: row.paid_at ? String(row.paid_at) : null,
    settled: Number(row.settled ?? 0) === 1,
    createdAt: String(row.created_at),
  };
}

function mapLinkRow(row: PaymentLinkDbRow, orders: PaymentLinkOrderItem[] = []): PaymentLinkItem {
  const amountCents = Number(row.amount_cents ?? 0);
  const passFees = Number(row.pass_fees_to_customer ?? 1) === 1;
  const pixFeePercent = Number(row.pix_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.pixFeePercent);
  const cardFeePercent = Number(row.card_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.cardFeePercent);

  return {
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    description: row.description ? String(row.description) : null,
    amountCents,
    clientId: row.client_id ? String(row.client_id) : null,
    clientName: row.client_name ? String(row.client_name) : null,
    sourcePaymentId: row.source_payment_id ? String(row.source_payment_id) : null,
    allowPix: Number(row.allow_pix ?? 1) === 1,
    allowCard: Number(row.allow_card ?? 1) === 1,
    allowInstallments: Number(row.allow_installments ?? 1) === 1,
    maxInstallments: Math.max(1, Math.min(12, Number(row.max_installments ?? 12))),
    passFeesToCustomer: passFees,
    pixFeePercent,
    cardFeePercent,
    singleUse: Number(row.single_use ?? 1) === 1,
    status: (String(row.status || 'ativo') as PaymentLinkItem['status']),
    paidCount: Number(row.paid_count ?? 0),
    totalReceivedCents: Number(row.total_received_cents ?? 0),
    lastPaidAt: row.last_paid_at ? String(row.last_paid_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    pixPricing: calculateGrossAmountCents(amountCents, pixFeePercent, passFees),
    cardBasePricing: calculateGrossAmountCents(amountCents, cardFeePercent, passFees),
    recentOrders: orders,
  };
}

function slugifyBase(text: string): string {
  const clean = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 34);
  return clean || 'pagamento';
}

async function generateUniqueSlug(title: string): Promise<string> {
  const db = getDatabase();
  const base = slugifyBase(title);
  for (let i = 0; i < 6; i++) {
    const suffix = randomBytes(3).toString('hex');
    const candidate = `${base}-${suffix}`;
    const existing = await db.prepare('SELECT id FROM payment_links WHERE slug = ? LIMIT 1').get(candidate);
    if (!existing) return candidate;
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
}

export async function listPaymentLinksAdmin(): Promise<{
  links: PaymentLinkItem[];
  feeSettings: MercadoPagoFeeSettings;
  mpConnected: boolean;
  hasPublicKey: boolean;
}> {
  await ensurePaymentLinkTables();
  const db = getDatabase();

  const rows = (await db
    .prepare(
      `SELECT l.*, c.name AS client_name
       FROM payment_links l
       LEFT JOIN clients c ON c.id = l.client_id
       WHERE l.clinic_id = ?
       ORDER BY l.created_at DESC`
    )
    .all(IDS.clinic)) as PaymentLinkDbRow[];

  const orderRows = (await db
    .prepare(
      `SELECT * FROM payment_link_orders
       WHERE clinic_id = ?
       ORDER BY created_at DESC`
    )
    .all(IDS.clinic)) as PaymentLinkOrderDbRow[];

  const ordersByLink = new Map<string, PaymentLinkOrderItem[]>();
  for (const o of orderRows) {
    const linkId = String(o.payment_link_id);
    if (!ordersByLink.has(linkId)) ordersByLink.set(linkId, []);
    const arr = ordersByLink.get(linkId)!;
    if (arr.length < 15) {
      arr.push(mapOrderRow(o));
    }
  }

  const [feeSettings, mpPublic, publicKey] = await Promise.all([
    getMercadoPagoFeeSettings(),
    getMercadoPagoPublicStatus(),
    getMercadoPagoPublicKey(),
  ]);

  return {
    links: rows.map((r) => mapLinkRow(r, ordersByLink.get(String(r.id)) || [])),
    feeSettings,
    mpConnected: mpPublic.connected,
    hasPublicKey: Boolean(publicKey),
  };
}

export type CreatePaymentLinkInput = {
  title: string;
  description?: string | null;
  amountCents: number;
  clientId?: string | null;
  sourcePaymentId?: string | null;
  allowPix?: boolean;
  allowCard?: boolean;
  allowInstallments?: boolean;
  maxInstallments?: number;
  passFeesToCustomer?: boolean;
  pixFeePercent?: number;
  cardFeePercent?: number;
  singleUse?: boolean;
};

export async function createPaymentLinkAdmin(
  input: CreatePaymentLinkInput,
  actorUserId?: string
): Promise<PaymentLinkItem> {
  await ensurePaymentLinkTables();
  const title = (input.title || '').trim();
  if (title.length < 2) {
    throw new Error('Informe um título para o link de pagamento.');
  }

  const amountCents = Math.round(Number(input.amountCents || 0));
  if (!Number.isFinite(amountCents) || amountCents < 100) {
    throw new Error('O valor do link deve ser de pelo menos R$ 1,00.');
  }

  const allowPix = input.allowPix !== false;
  const allowCard = input.allowCard !== false;
  if (!allowPix && !allowCard) {
    throw new Error('Ative pelo menos uma forma de pagamento (PIX ou Cartão).');
  }

  const allowInstallments = allowCard ? input.allowInstallments !== false : false;
  const maxInstallments = allowInstallments
    ? Math.max(2, Math.min(12, Math.round(Number(input.maxInstallments || 12))))
    : 1;

  const currentFees = await getMercadoPagoFeeSettings();
  const passFees =
    input.passFeesToCustomer !== undefined ? Boolean(input.passFeesToCustomer) : currentFees.passFeesDefault;
  const pixFeePercent =
    input.pixFeePercent !== undefined
      ? Math.max(0, Math.min(25, Number(input.pixFeePercent) || 0))
      : currentFees.pixFeePercent;
  const cardFeePercent =
    input.cardFeePercent !== undefined
      ? Math.max(0, Math.min(35, Number(input.cardFeePercent) || 0))
      : currentFees.cardFeePercent;

  const singleUse = input.singleUse !== false;
  const id = randomUUID();
  const slug = await generateUniqueSlug(title);
  const nowIso = new Date().toISOString();
  const db = getDatabase();

  await db
    .prepare(
      `INSERT INTO payment_links (
        id, clinic_id, slug, title, description, amount_cents, client_id, source_payment_id,
        allow_pix, allow_card, allow_installments, max_installments, pass_fees_to_customer,
        pix_fee_percent, card_fee_percent, single_use, status, paid_count, total_received_cents,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ativo', 0, 0, ?, ?, ?)`
    )
    .run(
      id,
      IDS.clinic,
      slug,
      title.slice(0, 140),
      input.description ? input.description.trim().slice(0, 600) : null,
      amountCents,
      input.clientId || null,
      input.sourcePaymentId || null,
      allowPix ? 1 : 0,
      allowCard ? 1 : 0,
      allowInstallments ? 1 : 0,
      maxInstallments,
      passFees ? 1 : 0,
      pixFeePercent,
      cardFeePercent,
      singleUse ? 1 : 0,
      actorUserId || null,
      nowIso,
      nowIso
    );

  await recordAuditLog({
    clinicId: IDS.clinic,
    actorType: 'admin',
    actorId: actorUserId || null,
    actorName: 'Administração',
    category: 'financeiro',
    action: 'criar_link_pagamento',
    title: 'Link de Pagamento Criado',
    description: `Link "${title}" criado no valor base de R$ ${(amountCents / 100).toFixed(2)} (PIX: ${allowPix ? 'Sim' : 'Não'}, Cartão: ${allowCard ? (allowInstallments ? `até ${maxInstallments}x` : 'à vista') : 'Não'}, Repasse taxas: ${passFees ? 'Sim' : 'Não'}).`,
    severity: 'info',
    details: { id, slug, amountCents, allowPix, allowCard, allowInstallments, maxInstallments, passFees },
  }).catch(() => null);

  const row = (await db
    .prepare(
      `SELECT l.*, c.name AS client_name
       FROM payment_links l
       LEFT JOIN clients c ON c.id = l.client_id
       WHERE l.id = ?`
    )
    .get(id)) as PaymentLinkDbRow;

  return mapLinkRow(row, []);
}

export async function updatePaymentLinkAdmin(
  id: string,
  updates: {
    status?: 'ativo' | 'pausado' | 'cancelado';
    title?: string;
    description?: string | null;
    allowPix?: boolean;
    allowCard?: boolean;
    allowInstallments?: boolean;
    maxInstallments?: number;
    passFeesToCustomer?: boolean;
    singleUse?: boolean;
  }
): Promise<PaymentLinkItem> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const existing = (await db
    .prepare('SELECT * FROM payment_links WHERE id = ? AND clinic_id = ?')
    .get(id, IDS.clinic)) as PaymentLinkDbRow | undefined;

  if (!existing) {
    throw new Error('Link de pagamento não encontrado.');
  }

  const nextAllowPix = updates.allowPix !== undefined ? updates.allowPix : Number(existing.allow_pix) === 1;
  const nextAllowCard = updates.allowCard !== undefined ? updates.allow_card : Number(existing.allow_card) === 1;
  if (!nextAllowPix && !nextAllowCard) {
    throw new Error('Mantenha pelo menos uma forma de pagamento ativa (PIX ou Cartão).');
  }

  const nextAllowInstallments =
    nextAllowCard && (updates.allowInstallments !== undefined ? updates.allowInstallments : Number(existing.allow_installments) === 1);
  const nextMaxInstallments = nextAllowInstallments
    ? Math.max(2, Math.min(12, Math.round(Number(updates.maxInstallments ?? existing.max_installments ?? 12))))
    : 1;

  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `UPDATE payment_links
       SET status = ?,
           title = ?,
           description = ?,
           allow_pix = ?,
           allow_card = ?,
           allow_installments = ?,
           max_installments = ?,
           pass_fees_to_customer = ?,
           single_use = ?,
           updated_at = ?
       WHERE id = ? AND clinic_id = ?`
    )
    .run(
      updates.status ?? existing.status,
      updates.title !== undefined ? updates.title.trim().slice(0, 140) || existing.title : existing.title,
      updates.description !== undefined ? (updates.description ? updates.description.trim().slice(0, 600) : null) : existing.description,
      nextAllowPix ? 1 : 0,
      nextAllowCard ? 1 : 0,
      nextAllowInstallments ? 1 : 0,
      nextMaxInstallments,
      updates.passFeesToCustomer !== undefined ? (updates.passFeesToCustomer ? 1 : 0) : existing.pass_fees_to_customer,
      updates.singleUse !== undefined ? (updates.singleUse ? 1 : 0) : existing.single_use,
      nowIso,
      id,
      IDS.clinic
    );

  const row = (await db
    .prepare(
      `SELECT l.*, c.name AS client_name
       FROM payment_links l
       LEFT JOIN clients c ON c.id = l.client_id
       WHERE l.id = ?`
    )
    .get(id)) as PaymentLinkDbRow;

  const orderRows = (await db
    .prepare('SELECT * FROM payment_link_orders WHERE payment_link_id = ? ORDER BY created_at DESC LIMIT 15')
    .all(id)) as PaymentLinkOrderDbRow[];

  return mapLinkRow(row, orderRows.map(mapOrderRow));
}

export async function deletePaymentLinkAdmin(id: string): Promise<void> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const existing = await db
    .prepare('SELECT id, title FROM payment_links WHERE id = ? AND clinic_id = ?')
    .get(id, IDS.clinic);
  if (!existing) throw new Error('Link de pagamento não encontrado.');
  await db.prepare('DELETE FROM payment_links WHERE id = ? AND clinic_id = ?').run(id, IDS.clinic);
}

export async function getPublicPaymentLinkBySlug(slug: string): Promise<PublicPaymentLinkData | null> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const row = (await db
    .prepare('SELECT * FROM payment_links WHERE slug = ? AND clinic_id = ? LIMIT 1')
    .get(slug, IDS.clinic)) as PaymentLinkDbRow | undefined;

  if (!row) return null;

  const amountCents = Number(row.amount_cents ?? 0);
  const passFees = Number(row.pass_fees_to_customer ?? 1) === 1;
  const pixFeePercent = Number(row.pix_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.pixFeePercent);
  const cardFeePercent = Number(row.card_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.cardFeePercent);

  const [mpStatus, publicKey] = await Promise.all([
    getMercadoPagoPublicStatus(),
    getMercadoPagoPublicKey(),
  ]);

  let paidReceipt: PublicPaymentLinkData['paidReceipt'] = null;
  if (row.status === 'pago' && Number(row.single_use) === 1) {
    const approvedOrder = (await db
      .prepare(
        `SELECT id, method, installments, payer_name, charged_amount_cents, total_with_installments_cents, paid_at, mp_payment_id
         FROM payment_link_orders
         WHERE payment_link_id = ? AND settled = 1
         ORDER BY COALESCE(paid_at, updated_at) DESC
         LIMIT 1`
      )
      .get(row.id)) as
      | {
          id: string;
          method: string;
          installments: number;
          payer_name: string;
          charged_amount_cents: number;
          total_with_installments_cents: number | null;
          paid_at: string | null;
          mp_payment_id: string | null;
        }
      | undefined;

    if (approvedOrder) {
      paidReceipt = {
        orderId: approvedOrder.id,
        method: approvedOrder.method,
        installments: Number(approvedOrder.installments ?? 1),
        payerFirstName: (approvedOrder.payer_name || 'Cliente').split(/\s+/)[0] || 'Cliente',
        totalPaidCents: Number(approvedOrder.total_with_installments_cents ?? approvedOrder.charged_amount_cents ?? amountCents),
        paidAt: approvedOrder.paid_at,
        mpPaymentId: approvedOrder.mp_payment_id,
      };
    }
  }

  return {
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    description: row.description ? String(row.description) : null,
    amountCents,
    allowPix: Number(row.allow_pix ?? 1) === 1,
    allowCard: Number(row.allow_card ?? 1) === 1,
    allowInstallments: Number(row.allow_installments ?? 1) === 1,
    maxInstallments: Math.max(1, Math.min(12, Number(row.max_installments ?? 12))),
    passFeesToCustomer: passFees,
    pixFeePercent,
    cardFeePercent,
    singleUse: Number(row.single_use ?? 1) === 1,
    status: row.status as PublicPaymentLinkData['status'],
    pixPricing: calculateGrossAmountCents(amountCents, pixFeePercent, passFees),
    cardBasePricing: calculateGrossAmountCents(amountCents, cardFeePercent, passFees),
    mpConnected: mpStatus.connected,
    publicKey,
    prefill: null,
    paidReceipt,
  };
}

type MpInstallmentApiEntry = {
  payment_method_id?: string;
  payment_type_id?: string;
  issuer?: {
    id?: string | number;
    name?: string;
    thumbnail?: string;
    secure_thumbnail?: string;
  };
  payer_costs?: Array<{
    installments?: number;
    installment_rate?: number;
    installment_amount?: number;
    total_amount?: number;
    recommended_message?: string;
  }>;
};

export async function getInstallmentsForPaymentLink(
  slug: string,
  rawBin?: string | null
): Promise<{
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  issuerId: string | null;
  issuerName: string | null;
  thumbnail: string | null;
  baseChargedCents: number;
  plans: InstallmentPlanOption[];
}> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const row = (await db
    .prepare('SELECT * FROM payment_links WHERE slug = ? AND clinic_id = ? LIMIT 1')
    .get(slug, IDS.clinic)) as PaymentLinkDbRow | undefined;

  if (!row) {
    throw new Error('Link de pagamento não encontrado.');
  }

  const amountCents = Number(row.amount_cents ?? 0);
  const passFees = Number(row.pass_fees_to_customer ?? 1) === 1;
  const cardFeePercent = Number(row.card_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.cardFeePercent);
  const cardPricing = calculateGrossAmountCents(amountCents, cardFeePercent, passFees);
  const allowInstallments = Number(row.allow_installments ?? 1) === 1;
  const maxInst = allowInstallments ? Math.max(1, Math.min(12, Number(row.max_installments ?? 12))) : 1;

  const cleanBin = cleanDigits(rawBin).slice(0, 8);
  const lookupBin = cleanBin.length >= 6 ? cleanBin.slice(0, 6) : '411111';
  const amountStr = (cardPricing.totalCents / 100).toFixed(2);

  const fallbackPlan: InstallmentPlanOption = {
    installments: 1,
    installmentRate: 0,
    installmentAmountCents: cardPricing.totalCents,
    totalAmountCents: cardPricing.totalCents,
    hasInterest: false,
    recommendedMessage: `1x de ${new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(
      cardPricing.totalCents / 100
    )} (à vista)`,
  };

  try {
    const mpStatus = await getMercadoPagoPublicStatus();
    if (!mpStatus.connected) {
      return {
        paymentMethodId: null,
        paymentMethodName: null,
        issuerId: null,
        issuerName: null,
        thumbnail: null,
        baseChargedCents: cardPricing.totalCents,
        plans: [fallbackPlan],
      };
    }

    const res = await mpFetchJson<MpInstallmentApiEntry[]>(
      `/v1/payment_methods/installments?bin=${encodeURIComponent(lookupBin)}&amount=${encodeURIComponent(
        amountStr
      )}&locale=pt-BR`
    );

    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
      return {
        paymentMethodId: null,
        paymentMethodName: null,
        issuerId: null,
        issuerName: null,
        thumbnail: null,
        baseChargedCents: cardPricing.totalCents,
        plans: [fallbackPlan],
      };
    }

    const chosen = res.data.find((r) => r.payment_type_id === 'credit_card') || res.data[0];
    const payerCosts = (chosen.payer_costs || [])
      .filter((pc) => {
        const count = Number(pc.installments || 0);
        return count >= 1 && count <= maxInst;
      })
      .sort((a, b) => Number(a.installments || 0) - Number(b.installments || 0));

    const plans: InstallmentPlanOption[] =
      payerCosts.length > 0
        ? payerCosts.map((pc) => {
            const count = Number(pc.installments || 1);
            const rate = Number(pc.installment_rate || 0);
            const instCents = Math.round(Number(pc.installment_amount || 0) * 100) || Math.round(cardPricing.totalCents / count);
            const totalCents = Math.round(Number(pc.total_amount || 0) * 100) || instCents * count;
            const brlInst = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(instCents / 100);
            const hasInterest = rate > 0 && totalCents > cardPricing.totalCents;
            return {
              installments: count,
              installmentRate: rate,
              installmentAmountCents: instCents,
              totalAmountCents: totalCents,
              hasInterest,
              recommendedMessage:
                count === 1
                  ? `1x de ${brlInst} (à vista)`
                  : `${count}x de ${brlInst}${hasInterest ? '' : ' sem juros'}`,
            };
          })
        : [fallbackPlan];

    return {
      paymentMethodId: chosen.payment_method_id || null,
      paymentMethodName: chosen.payment_method_id ? chosen.payment_method_id.toUpperCase() : null,
      issuerId: chosen.issuer?.id != null ? String(chosen.issuer.id) : null,
      issuerName: chosen.issuer?.name || null,
      thumbnail: chosen.issuer?.secure_thumbnail || chosen.issuer?.thumbnail || null,
      baseChargedCents: cardPricing.totalCents,
      plans,
    };
  } catch {
    return {
      paymentMethodId: null,
      paymentMethodName: null,
      issuerId: null,
      issuerName: null,
      thumbnail: null,
      baseChargedCents: cardPricing.totalCents,
      plans: [fallbackPlan],
    };
  }
}

export async function createPaymentLinkPixOrder(
  slug: string,
  input: {
    name: string;
    cpf: string;
    email?: string | null;
    phone?: string | null;
  },
  request?: Request
): Promise<{
  orderId: string;
  mpPaymentId: string;
  status: string;
  baseAmountCents: number;
  feeAmountCents: number;
  chargedAmountCents: number;
  qrCode: string;
  qrCodeBase64: string | null;
  ticketUrl: string | null;
  expiresAt: string | null;
}> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const link = (await db
    .prepare('SELECT * FROM payment_links WHERE slug = ? AND clinic_id = ? LIMIT 1')
    .get(slug, IDS.clinic)) as PaymentLinkDbRow | undefined;

  if (!link) throw new Error('Link de pagamento não encontrado.');
  if (link.status === 'pago') throw new Error('Este link de pagamento já foi quitado.');
  if (link.status !== 'ativo') throw new Error('Este link de pagamento está pausado ou indisponível no momento.');
  if (Number(link.allow_pix) !== 1) throw new Error('Pagamento via PIX não está habilitado para este link.');

  const mpStatus = await getMercadoPagoPublicStatus();
  if (!mpStatus.connected) {
    throw new Error('O gateway Mercado Pago da clínica ainda não foi conectado.');
  }

  const cleanName = (input.name || '').trim();
  if (cleanName.length < 3) {
    throw new Error('Por favor, informe seu nome completo para gerar o PIX.');
  }
  const cpfDigits = cleanDigits(input.cpf);
  if (!isValidCpf(cpfDigits)) {
    throw new Error('CPF inválido. Confira os 11 dígitos e tente novamente.');
  }
  const cleanPhone = cleanDigits(input.phone || '');
  const cleanEmail = sanitizeEmail(input.email);

  const amountCents = Number(link.amount_cents ?? 0);
  const passFees = Number(link.pass_fees_to_customer ?? 1) === 1;
  const pixFeePercent = Number(link.pix_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.pixFeePercent);
  const pricing = calculateGrossAmountCents(amountCents, pixFeePercent, passFees);

  // Reutiliza PIX pendente recente para mesma cliente e mesmo valor
  const existing = (await db
    .prepare(
      `SELECT id, mp_payment_id, mp_status, charged_amount_cents, qr_code, qr_code_base64, ticket_url, expires_at
       FROM payment_link_orders
       WHERE payment_link_id = ? AND clinic_id = ? AND method = 'pix'
         AND payer_cpf = ? AND charged_amount_cents = ?
         AND mp_status IN ('pending', 'in_process') AND settled = 0 AND qr_code IS NOT NULL
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(link.id, IDS.clinic, cpfDigits, pricing.totalCents)) as
    | {
        id: string;
        mp_payment_id: string | null;
        mp_status: string;
        charged_amount_cents: number;
        qr_code: string | null;
        qr_code_base64: string | null;
        ticket_url: string | null;
        expires_at: string | null;
      }
    | undefined;

  const twoMinMs = 2 * 60 * 1000;
  if (
    existing &&
    existing.qr_code &&
    existing.mp_payment_id &&
    (!existing.expires_at || new Date(existing.expires_at).getTime() > Date.now() + twoMinMs)
  ) {
    return {
      orderId: existing.id,
      mpPaymentId: existing.mp_payment_id,
      status: existing.mp_status,
      baseAmountCents: pricing.baseCents,
      feeAmountCents: pricing.feeCents,
      chargedAmountCents: existing.charged_amount_cents,
      qrCode: existing.qr_code,
      qrCodeBase64: existing.qr_code_base64,
      ticketUrl: existing.ticket_url,
      expiresAt: existing.expires_at,
    };
  }

  const orderId = randomUUID();
  const { firstName, lastName } = splitFullName(cleanName);
  const webhookUrl = getMercadoPagoWebhookUrl(request);
  const isLocalWebhook = webhookUrl.includes('localhost') || webhookUrl.includes('127.0.0.1');

  const requestBody: Record<string, unknown> = {
    transaction_amount: Number((pricing.totalCents / 100).toFixed(2)),
    description: `${link.title} - Camila Machado`.slice(0, 200),
    payment_method_id: 'pix',
    external_reference: `PLORDER:${orderId}`,
    payer: {
      email: cleanEmail,
      first_name: firstName,
      last_name: lastName,
      identification: {
        type: 'CPF',
        number: cpfDigits,
      },
    },
  };
  if (!isLocalWebhook) {
    requestBody.notification_url = `${webhookUrl}?clinic_id=${encodeURIComponent(IDS.clinic)}`;
  }

  const res = await mpFetchJson<MpPaymentPayload>('/v1/payments', {
    method: 'POST',
    body: requestBody,
    idempotencyKey: orderId,
  });

  const txData = res.data?.point_of_interaction?.transaction_data;
  if (!res.ok || !res.data?.id || !txData?.qr_code) {
    const causeMsg = res.data?.cause?.[0]?.description;
    throw new Error(
      `Não foi possível gerar o PIX no Mercado Pago: ${causeMsg || res.data?.message || res.data?.error || `HTTP ${res.status}`}`
    );
  }

  const nowIso = new Date().toISOString();
  const mpPaymentId = String(res.data.id);
  const expiresAt = res.data.date_of_expiration || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  await db
    .prepare(
      `INSERT INTO payment_link_orders (
        id, clinic_id, payment_link_id, payment_id, client_id, method, installments,
        base_amount_cents, fee_amount_cents, charged_amount_cents, total_with_installments_cents,
        payer_name, payer_cpf, payer_email, payer_phone, mp_payment_id, mp_payment_method_id,
        mp_status, mp_status_detail, qr_code, qr_code_base64, ticket_url, expires_at,
        settled, raw_response_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'pix', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pix', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    )
    .run(
      orderId,
      IDS.clinic,
      link.id,
      link.source_payment_id || null,
      link.client_id || null,
      pricing.baseCents,
      pricing.feeCents,
      pricing.totalCents,
      pricing.totalCents,
      cleanName,
      cpfDigits,
      input.email?.trim() ? cleanEmail : null,
      cleanPhone || null,
      mpPaymentId,
      String(res.data.status || 'pending'),
      res.data.status_detail || null,
      txData.qr_code,
      txData.qr_code_base64 || null,
      txData.ticket_url || null,
      expiresAt,
      JSON.stringify({ id: mpPaymentId, status: res.data.status, status_detail: res.data.status_detail }),
      nowIso,
      nowIso
    );

  return {
    orderId,
    mpPaymentId,
    status: String(res.data.status || 'pending'),
    baseAmountCents: pricing.baseCents,
    feeAmountCents: pricing.feeCents,
    chargedAmountCents: pricing.totalCents,
    qrCode: txData.qr_code,
    qrCodeBase64: txData.qr_code_base64 || null,
    ticketUrl: txData.ticket_url || null,
    expiresAt,
  };
}

export async function createPaymentLinkCardOrder(
  slug: string,
  input: {
    name: string;
    cpf: string;
    email?: string | null;
    phone?: string | null;
    token: string;
    paymentMethodId?: string | null;
    issuerId?: string | null;
    bin?: string | null;
    installments?: number;
    deviceId?: string | null;
  },
  request?: Request
): Promise<{
  orderId: string;
  mpPaymentId: string | null;
  approved: boolean;
  pending: boolean;
  rejected: boolean;
  status: string;
  statusDetail: string | null;
  friendlyMessage: string | null;
  installments: number;
  baseAmountCents: number;
  feeAmountCents: number;
  chargedAmountCents: number;
  totalPaidCents: number;
  paidAt: string | null;
}> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const link = (await db
    .prepare('SELECT * FROM payment_links WHERE slug = ? AND clinic_id = ? LIMIT 1')
    .get(slug, IDS.clinic)) as PaymentLinkDbRow | undefined;

  if (!link) throw new Error('Link de pagamento não encontrado.');
  if (link.status === 'pago') throw new Error('Este link de pagamento já foi quitado.');
  if (link.status !== 'ativo') throw new Error('Este link de pagamento está pausado ou indisponível no momento.');
  if (Number(link.allow_card) !== 1) throw new Error('Pagamento via cartão não está habilitado para este link.');

  const mpStatus = await getMercadoPagoPublicStatus();
  if (!mpStatus.connected) {
    throw new Error('O gateway Mercado Pago da clínica ainda não foi conectado.');
  }

  const cleanName = (input.name || '').trim();
  if (cleanName.length < 3) {
    throw new Error('Por favor, informe seu nome completo.');
  }
  const cpfDigits = cleanDigits(input.cpf);
  if (!isValidCpf(cpfDigits)) {
    throw new Error('CPF inválido. Confira os 11 dígitos e tente novamente.');
  }

  const cardToken = (input.token || '').trim();
  if (!cardToken) {
    throw new Error('Token do cartão não gerado. Preencha corretamente os dados do cartão.');
  }

  const allowInstallments = Number(link.allow_installments ?? 1) === 1;
  const maxInst = allowInstallments ? Math.max(1, Math.min(12, Number(link.max_installments ?? 12))) : 1;
  const installments = Math.max(1, Math.min(maxInst, Math.round(Number(input.installments || 1))));

  const amountCents = Number(link.amount_cents ?? 0);
  const passFees = Number(link.pass_fees_to_customer ?? 1) === 1;
  const cardFeePercent = Number(link.card_fee_percent ?? DEFAULT_MERCADOPAGO_FEES.cardFeePercent);
  const pricing = calculateGrossAmountCents(amountCents, cardFeePercent, passFees);

  let paymentMethodId = (input.paymentMethodId || '').trim() || null;
  let issuerId = (input.issuerId || '').trim() || null;
  const cleanBin = cleanDigits(input.bin).slice(0, 6);
  if ((!paymentMethodId || !issuerId) && cleanBin.length === 6) {
    const resolved = await getInstallmentsForPaymentLink(slug, cleanBin).catch(() => null);
    if (resolved) {
      if (!paymentMethodId) paymentMethodId = resolved.paymentMethodId;
      if (!issuerId) issuerId = resolved.issuerId;
    }
  }

  if (!paymentMethodId) {
    throw new Error('Não foi possível identificar a bandeira do cartão. Confira o número digitado.');
  }

  const cleanPhone = cleanDigits(input.phone || '');
  const cleanEmail = sanitizeEmail(input.email);
  const orderId = randomUUID();
  const { firstName, lastName } = splitFullName(cleanName);
  const webhookUrl = getMercadoPagoWebhookUrl(request);
  const isLocalWebhook = webhookUrl.includes('localhost') || webhookUrl.includes('127.0.0.1');

  const requestBody: Record<string, unknown> = {
    transaction_amount: Number((pricing.totalCents / 100).toFixed(2)),
    token: cardToken,
    description: `${link.title} - Camila Machado`.slice(0, 200),
    installments,
    payment_method_id: paymentMethodId,
    external_reference: `PLORDER:${orderId}`,
    statement_descriptor: 'CAMILA MACHADO',
    payer: {
      email: cleanEmail,
      first_name: firstName,
      last_name: lastName,
      identification: {
        type: 'CPF',
        number: cpfDigits,
      },
    },
  };
  if (issuerId && /^\d+$/.test(issuerId)) {
    requestBody.issuer_id = Number(issuerId);
  }
  if (!isLocalWebhook) {
    requestBody.notification_url = `${webhookUrl}?clinic_id=${encodeURIComponent(IDS.clinic)}`;
  }

  const res = await mpFetchJson<MpPaymentPayload>('/v1/payments', {
    method: 'POST',
    body: requestBody,
    idempotencyKey: orderId,
    extraHeaders: input.deviceId?.trim() ? { 'X-meli-session-id': input.deviceId.trim() } : undefined,
  });

  if (!res.ok || !res.data?.id) {
    const causeMsg = res.data?.cause?.[0]?.description;
    throw new Error(
      `Falha ao processar cartão no Mercado Pago: ${causeMsg || res.data?.message || res.data?.error || `HTTP ${res.status}`}`
    );
  }

  const nowIso = new Date().toISOString();
  const mpPaymentId = String(res.data.id);
  const status = String(res.data.status || 'pending');
  const statusDetail = res.data.status_detail || null;
  const totalPaidCents =
    res.data.transaction_details?.total_paid_amount != null
      ? Math.round(Number(res.data.transaction_details.total_paid_amount) * 100)
      : pricing.totalCents;

  await db
    .prepare(
      `INSERT INTO payment_link_orders (
        id, clinic_id, payment_link_id, payment_id, client_id, method, installments,
        base_amount_cents, fee_amount_cents, charged_amount_cents, total_with_installments_cents,
        payer_name, payer_cpf, payer_email, payer_phone, mp_payment_id, mp_payment_method_id,
        mp_status, mp_status_detail, settled, raw_response_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'card', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    )
    .run(
      orderId,
      IDS.clinic,
      link.id,
      link.source_payment_id || null,
      link.client_id || null,
      installments,
      pricing.baseCents,
      pricing.feeCents,
      pricing.totalCents,
      totalPaidCents,
      cleanName,
      cpfDigits,
      input.email?.trim() ? cleanEmail : null,
      cleanPhone || null,
      mpPaymentId,
      res.data.payment_method_id || paymentMethodId,
      status,
      statusDetail,
      JSON.stringify({
        id: mpPaymentId,
        status,
        status_detail: statusDetail,
        total_paid_amount: res.data.transaction_details?.total_paid_amount,
      }),
      nowIso,
      nowIso
    );

  if (status === 'approved') {
    await settlePaymentLinkOrder(orderId, res.data);
    return {
      orderId,
      mpPaymentId,
      approved: true,
      pending: false,
      rejected: false,
      status,
      statusDetail,
      friendlyMessage: null,
      installments,
      baseAmountCents: pricing.baseCents,
      feeAmountCents: pricing.feeCents,
      chargedAmountCents: pricing.totalCents,
      totalPaidCents,
      paidAt: res.data.date_approved || nowIso,
    };
  }

  if (status === 'rejected' || status === 'cancelled') {
    return {
      orderId,
      mpPaymentId,
      approved: false,
      pending: false,
      rejected: true,
      status,
      statusDetail,
      friendlyMessage: translateMercadoPagoStatusDetail(statusDetail),
      installments,
      baseAmountCents: pricing.baseCents,
      feeAmountCents: pricing.feeCents,
      chargedAmountCents: pricing.totalCents,
      totalPaidCents,
      paidAt: null,
    };
  }

  return {
    orderId,
    mpPaymentId,
    approved: false,
    pending: true,
    rejected: false,
    status,
    statusDetail,
    friendlyMessage: null,
    installments,
    baseAmountCents: pricing.baseCents,
    feeAmountCents: pricing.feeCents,
    chargedAmountCents: pricing.totalCents,
    totalPaidCents,
    paidAt: null,
  };
}

async function resolveOrCreateClientForLinkOrder(params: {
  explicitClientId: string | null;
  payerName: string;
  payerCpf: string;
  payerEmail: string | null;
  payerPhone: string | null;
}): Promise<string | null> {
  const db = getDatabase();
  const cleanCpfDigits = cleanDigits(params.payerCpf);
  const cleanPhone = cleanDigits(params.payerPhone);
  const cleanEmail = (params.payerEmail || '').trim().toLowerCase();

  let clientId: string | null = null;

  if (params.explicitClientId) {
    const found = (await db
      .prepare('SELECT id FROM clients WHERE id = ? AND clinic_id = ?')
      .get(params.explicitClientId, IDS.clinic)) as { id: string } | undefined;
    if (found) clientId = found.id;
  }

  if (!clientId && cleanCpfDigits.length === 11) {
    const byCpf = (await db
      .prepare(
        `SELECT c.id FROM clients c
         JOIN client_records cr ON cr.client_id = c.id
         WHERE c.clinic_id = ? AND REPLACE(REPLACE(REPLACE(cr.cpf, '.', ''), '-', ''), ' ', '') = ?
         LIMIT 1`
      )
      .get(IDS.clinic, cleanCpfDigits)) as { id: string } | undefined;
    if (byCpf) clientId = byCpf.id;
  }

  if (!clientId && cleanPhone.length >= 8) {
    const byPhone = (await db
      .prepare(
        `SELECT id FROM clients
         WHERE clinic_id = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '(', ''), ')', ''), '-', ''), ' ', ''), '+', '') LIKE '%' || ?
         LIMIT 1`
      )
      .get(IDS.clinic, cleanPhone.slice(-8))) as { id: string } | undefined;
    if (byPhone) clientId = byPhone.id;
  }

  if (!clientId && cleanEmail && !cleanEmail.endsWith('@camilaintegrativa.com.br')) {
    const byEmail = (await db
      .prepare('SELECT id FROM clients WHERE clinic_id = ? AND LOWER(email) = ? LIMIT 1')
      .get(IDS.clinic, cleanEmail)) as { id: string } | undefined;
    if (byEmail) clientId = byEmail.id;
  }

  if (!clientId && cleanPhone.length >= 8) {
    const newClientId = randomUUID();
    await db
      .prepare(
        `INSERT INTO clients (id, clinic_id, name, phone, email, status)
         VALUES (?, ?, ?, ?, ?, 'ativo')`
      )
      .run(newClientId, IDS.clinic, params.payerName, cleanPhone, cleanEmail || null);
    clientId = newClientId;
  }

  if (clientId && cleanCpfDigits.length === 11) {
    const nowRec = new Date().toISOString();
    const existingRec = await db
      .prepare('SELECT client_id FROM client_records WHERE client_id = ?')
      .get(clientId);
    if (existingRec) {
      await db
        .prepare('UPDATE client_records SET cpf = COALESCE(cpf, ?), updated_at = ? WHERE client_id = ?')
        .run(cleanCpfDigits, nowRec, clientId);
    } else {
      await db
        .prepare('INSERT INTO client_records (client_id, cpf, updated_at) VALUES (?, ?, ?)')
        .run(clientId, cleanCpfDigits, nowRec);
    }
  }

  return clientId;
}

export async function settlePaymentLinkOrder(orderId: string, mpPayload: MpPaymentPayload): Promise<boolean> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const nowIso = new Date().toISOString();
  const paidAtIso = mpPayload.date_approved ? new Date(mpPayload.date_approved).toISOString() : nowIso;
  const mpPaymentId = mpPayload.id != null ? String(mpPayload.id) : null;
  const clinicMethod = mapMpMethodToClinicMethod(mpPayload.payment_method_id, mpPayload.payment_type_id);
  const totalPaidFromMp =
    mpPayload.transaction_details?.total_paid_amount != null
      ? Math.round(Number(mpPayload.transaction_details.total_paid_amount) * 100)
      : null;

  const outcome = await db.transaction(async () => {
    const order = (await db
      .prepare('SELECT * FROM payment_link_orders WHERE id = ? AND clinic_id = ?')
      .get(orderId, IDS.clinic)) as PaymentLinkOrderDbRow | undefined;

    if (!order || Number(order.settled) === 1) {
      return null;
    }

    const link = (await db
      .prepare('SELECT * FROM payment_links WHERE id = ? AND clinic_id = ?')
      .get(order.payment_link_id, IDS.clinic)) as PaymentLinkDbRow | undefined;

    if (!link) return null;

    const finalClientId = await resolveOrCreateClientForLinkOrder({
      explicitClientId: order.client_id || link.client_id || null,
      payerName: order.payer_name,
      payerCpf: order.payer_cpf,
      payerEmail: order.payer_email,
      payerPhone: order.payer_phone,
    });

    const baseAmountCents = Number(order.base_amount_cents ?? link.amount_cents);
    const effectiveTotalCents = totalPaidFromMp ?? Number(order.charged_amount_cents ?? baseAmountCents);
    const feeStr =
      order.fee_amount_cents > 0
        ? ` | Taxa repassada: R$ ${(order.fee_amount_cents / 100).toFixed(2)}`
        : '';
    const instStr = Number(order.installments) > 1 ? ` em ${order.installments}x` : '';
    const cpfLabel = maskCpfPrivacy(order.payer_cpf);
    const txNote = `Link de Pagamento "${link.title}" — ${order.payer_name} (CPF ${cpfLabel})${instStr}${feeStr} · Total pago no MP: R$ ${(
      effectiveTotalCents / 100
    ).toFixed(2)} [MP:${mpPaymentId || order.mp_payment_id || order.id}]`;

    let finalPaymentId = order.payment_id || link.source_payment_id || null;

    if (finalPaymentId) {
      const existingInv = (await db
        .prepare(
          `SELECT id, amount_cents, paid_amount_cents, remaining_amount_cents, status, client_id
           FROM client_payments WHERE id = ? AND clinic_id = ?`
        )
        .get(finalPaymentId, IDS.clinic)) as
        | {
            id: string;
            amount_cents: number;
            paid_amount_cents: number;
            remaining_amount_cents: number;
            status: string;
            client_id: string | null;
          }
        | undefined;

      if (existingInv && existingInv.status !== 'pago' && Number(existingInv.remaining_amount_cents) > 0) {
        const curPaid = Number(existingInv.paid_amount_cents ?? 0);
        const curRem = Number(existingInv.remaining_amount_cents ?? 0);
        const totAmt = Number(existingInv.amount_cents ?? baseAmountCents);
        const settleAmt = Math.min(curRem, baseAmountCents);
        const newPaid = curPaid + settleAmt;
        const newRem = Math.max(0, totAmt - newPaid);

        await db
          .prepare(
            `UPDATE client_payments
             SET paid_amount_cents = ?, remaining_amount_cents = ?,
                 status = ?, payment_method = ?, paid_at = ?, notes = COALESCE(?, notes), updated_at = ?
             WHERE id = ? AND clinic_id = ?`
          )
          .run(newPaid, newRem, newRem === 0 ? 'pago' : 'parcial', clinicMethod, paidAtIso, txNote, nowIso, existingInv.id, IDS.clinic);

        const txClient = existingInv.client_id || finalClientId;
        if (txClient) {
          await db
            .prepare(
              `INSERT INTO payment_transactions (
                id, clinic_id, payment_id, client_id, amount_cents, payment_method, paid_at, notes, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(randomUUID(), IDS.clinic, existingInv.id, txClient, settleAmt, clinicMethod, paidAtIso, txNote, nowIso);
        }
      } else {
        finalPaymentId = null;
      }
    }

    if (!finalPaymentId) {
      finalPaymentId = randomUUID();
      await db
        .prepare(
          `INSERT INTO client_payments (
            id, clinic_id, client_id, entry_type, category, charge_type, description,
            amount_cents, paid_amount_cents, remaining_amount_cents, discount_cents,
            payment_method, status, paid_at, due_at, notes, created_at, updated_at
          ) VALUES (?, ?, ?, 'entrada', 'sessao_avulsa', 'link_pagamento', ?, ?, ?, 0, 0, ?, 'pago', ?, ?, ?, ?, ?)`
        )
        .run(
          finalPaymentId,
          IDS.clinic,
          finalClientId,
          `${link.title} (${order.payer_name})`.slice(0, 200),
          baseAmountCents,
          baseAmountCents,
          clinicMethod,
          paidAtIso,
          paidAtIso.slice(0, 10),
          txNote,
          nowIso,
          nowIso
        );

      if (finalClientId) {
        await db
          .prepare(
            `INSERT INTO payment_transactions (
              id, clinic_id, payment_id, client_id, amount_cents, payment_method, paid_at, notes, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            randomUUID(),
            IDS.clinic,
            finalPaymentId,
            finalClientId,
            baseAmountCents,
            clinicMethod,
            paidAtIso,
            txNote,
            nowIso
          );
      }
    }

    await db
      .prepare(
        `UPDATE payment_link_orders
         SET payment_id = ?,
             client_id = COALESCE(?, client_id),
             mp_status = 'approved',
             mp_status_detail = ?,
             mp_payment_method_id = COALESCE(?, mp_payment_method_id),
             total_with_installments_cents = ?,
             paid_at = COALESCE(paid_at, ?),
             settled = 1,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        finalPaymentId,
        finalClientId,
        mpPayload.status_detail || 'accredited',
        mpPayload.payment_method_id || null,
        effectiveTotalCents,
        paidAtIso,
        nowIso,
        order.id
      );

    const nextLinkStatus = Number(link.single_use) === 1 ? 'pago' : link.status;
    await db
      .prepare(
        `UPDATE payment_links
         SET paid_count = paid_count + 1,
             total_received_cents = total_received_cents + ?,
             last_paid_at = ?,
             status = ?,
             updated_at = ?
         WHERE id = ? AND clinic_id = ?`
      )
      .run(baseAmountCents, paidAtIso, nextLinkStatus, nowIso, link.id, IDS.clinic);

    return {
      finalPaymentId,
      finalClientId,
      baseAmountCents,
      effectiveTotalCents,
      clinicMethod,
      linkTitle: link.title,
      payerName: order.payer_name,
      payerPhone: order.payer_phone,
      installments: Number(order.installments ?? 1),
      mpPaymentId: mpPaymentId || order.mp_payment_id,
    };
  });

  if (!outcome) return false;

  await recordAuditLog({
    clinicId: IDS.clinic,
    actorType: 'sistema',
    actorName: 'Mercado Pago',
    category: 'financeiro',
    action: 'pagamento_link_aprovado',
    title: 'Link de Pagamento Quitado (Mercado Pago)',
    description: `Recebimento de R$ ${(outcome.baseAmountCents / 100).toFixed(2)} via Link "${outcome.linkTitle}" pago por ${outcome.payerName} (${outcome.clinicMethod.toUpperCase()}${outcome.installments > 1 ? ` ${outcome.installments}x` : ''}).`,
    severity: 'info',
    details: outcome,
  }).catch(() => null);

  await notifyAdminConfirmedPayment({
    paymentId: outcome.finalPaymentId,
    clientName: outcome.payerName,
    amountCents: outcome.baseAmountCents,
    paymentMethod: outcome.clinicMethod,
    serviceName: outcome.linkTitle,
  }).catch(() => null);

  if (outcome.finalClientId && outcome.payerPhone) {
    await triggerPaymentIdentifiedReminder({
      paymentId: outcome.finalPaymentId,
      clientId: outcome.finalClientId,
      clientName: outcome.payerName,
      clientPhone: outcome.payerPhone,
      serviceName: outcome.linkTitle,
      description: outcome.linkTitle,
      amountPaidNowCents: outcome.baseAmountCents,
      totalInvoiceNetCents: outcome.baseAmountCents,
      remainingCents: 0,
      paymentMethod: outcome.clinicMethod,
    }).catch(() => null);
  }

  return true;
}

export async function syncPaymentLinkOrderFromMpPayload(
  mpPayload: MpPaymentPayload
): Promise<{ handled: boolean; paymentId: string | null; settled: boolean }> {
  await ensurePaymentLinkTables();
  const db = getDatabase();
  const mpPaymentId = mpPayload.id != null ? String(mpPayload.id) : null;
  const extRef = mpPayload.external_reference ? String(mpPayload.external_reference) : '';

  let orderId: string | null = extRef.startsWith('PLORDER:') ? extRef.slice('PLORDER:'.length) : null;

  if (!orderId && mpPaymentId) {
    const found = (await db
      .prepare('SELECT id FROM payment_link_orders WHERE clinic_id = ? AND mp_payment_id = ? LIMIT 1')
      .get(IDS.clinic, mpPaymentId)) as { id: string } | undefined;
    if (found) orderId = found.id;
  }

  if (!orderId) {
    return { handled: false, paymentId: null, settled: false };
  }

  const order = (await db
    .prepare('SELECT id, payment_id, settled FROM payment_link_orders WHERE id = ? AND clinic_id = ? LIMIT 1')
    .get(orderId, IDS.clinic)) as { id: string; payment_id: string | null; settled: number } | undefined;

  if (!order) {
    return { handled: false, paymentId: null, settled: false };
  }

  const mpStatus = String(mpPayload.status || 'pending');
  const nowIso = new Date().toISOString();

  if (mpStatus === 'approved') {
    const settled = await settlePaymentLinkOrder(order.id, mpPayload);
    const updated = (await db
      .prepare('SELECT payment_id FROM payment_link_orders WHERE id = ?')
      .get(order.id)) as { payment_id: string | null } | undefined;
    return { handled: true, paymentId: updated?.payment_id || order.payment_id, settled };
  }

  await db
    .prepare(
      `UPDATE payment_link_orders
       SET mp_status = ?, mp_status_detail = ?, updated_at = ?
       WHERE id = ? AND settled = 0`
    )
    .run(mpStatus, mpPayload.status_detail || null, nowIso, order.id);

  return { handled: true, paymentId: order.payment_id, settled: Number(order.settled) === 1 };
}

export async function checkAndSyncPaymentLinkOrder(slug: string, orderId: string): Promise<{
  orderId: string;
  paid: boolean;
  status: string;
  statusDetail: string | null;
  method: string;
  installments: number;
  totalPaidCents: number;
  paidAt: string | null;
  mpPaymentId: string | null;
}> {
  await ensurePaymentLinkTables();
  const db = getDatabase();

  const order = (await db
    .prepare(
      `SELECT o.*
       FROM payment_link_orders o
       JOIN payment_links l ON l.id = o.payment_link_id
       WHERE o.id = ? AND l.slug = ? AND o.clinic_id = ?
       LIMIT 1`
    )
    .get(orderId, slug, IDS.clinic)) as PaymentLinkOrderDbRow | undefined;

  if (!order) {
    throw new Error('Pedido de pagamento não encontrado.');
  }

  if (Number(order.settled) !== 1 && order.mp_payment_id) {
    const res = await mpFetchJson<MpPaymentPayload>(
      `/v1/payments/${encodeURIComponent(order.mp_payment_id)}`
    ).catch(() => null);
    if (res?.ok && res.data?.id) {
      await syncPaymentLinkOrderFromMpPayload(res.data);
    }
  }

  const fresh = (await db
    .prepare('SELECT * FROM payment_link_orders WHERE id = ? LIMIT 1')
    .get(order.id)) as PaymentLinkOrderDbRow;

  const isPaid = Number(fresh.settled) === 1 || fresh.mp_status === 'approved';
  return {
    orderId: fresh.id,
    paid: isPaid,
    status: fresh.mp_status,
    statusDetail: fresh.mp_status_detail,
    method: fresh.method,
    installments: Number(fresh.installments ?? 1),
    totalPaidCents: Number(fresh.total_with_installments_cents ?? fresh.charged_amount_cents),
    paidAt: fresh.paid_at,
    mpPaymentId: fresh.mp_payment_id,
  };
}
