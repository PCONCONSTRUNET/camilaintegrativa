import 'server-only';

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { getDatabase, IDS } from '@/lib/db';
import { recordAuditLog } from '@/lib/audit';
import { triggerPaymentIdentifiedReminder } from '@/lib/whatsapp-reminders';
import { notifyAdminConfirmedPayment } from '@/lib/admin-push-alerts';
import { getPushConfig, renderPushTemplate } from '@/lib/push-configs';
import { sendOneSignalPush } from '@/lib/onesignal';

const MP_API_BASE = 'https://api.mercadopago.com';
const MP_AUTH_BASE = 'https://auth.mercadopago.com/authorization';

export type MercadoPagoConnectionPublic = {
  connected: boolean;
  provider: 'mercadopago' | null;
  pixEnabled: boolean;
  cardEnabled: boolean;
};

export type MercadoPagoAdminStatus = {
  platformConfigured: boolean;
  pkceEnabled: boolean;
  redirectUri: string;
  webhookUrl: string;
  connection: {
    connected: boolean;
    mpUserId: string | null;
    mpNickname: string | null;
    mpEmail: string | null;
    mpFirstName: string | null;
    mpLastName: string | null;
    publicKey: string | null;
    liveMode: boolean;
    expiresAt: string | null;
    connectedAt: string | null;
    disconnectedAt: string | null;
    lastWebhookAt: string | null;
    updatedAt: string | null;
  };
};

export type MercadoPagoPixResult = {
  orderId: string;
  mpPaymentId: string;
  status: string;
  statusDetail: string | null;
  amountCents: number;
  qrCode: string;
  qrCodeBase64: string | null;
  ticketUrl: string | null;
  expiresAt: string | null;
};

export type MercadoPagoCardCheckoutResult = {
  orderId: string;
  preferenceId: string;
  initPoint: string;
  amountCents: number;
};

export type MercadoPagoInvoiceSyncResult = {
  paymentId: string;
  paid: boolean;
  status: string;
  paidAmountCents: number;
  remainingAmountCents: number;
  paymentMethod: string;
  paidAt: string | null;
  mpStatus: string | null;
  mpPaymentId: string | null;
};

let tablesInitialized = false;

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS clinic_mercadopago_connections (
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
  )`,
  `CREATE TABLE IF NOT EXISTS mercadopago_payment_orders (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mp_orders_payment_id ON mercadopago_payment_orders(payment_id)`,
  `CREATE INDEX IF NOT EXISTS idx_mp_orders_mp_payment_id ON mercadopago_payment_orders(mp_payment_id)`,
  `CREATE INDEX IF NOT EXISTS idx_mp_orders_preference_id ON mercadopago_payment_orders(mp_preference_id)`,
];

export async function ensureMercadoPagoTables(): Promise<void> {
  if (tablesInitialized) return;
  try {
    const db = getDatabase();
    for (const sql of DDL_STATEMENTS) {
      await db.exec(sql);
    }
    tablesInitialized = true;
  } catch (err) {
    console.error('[mercadopago] Erro ao inicializar tabelas Mercado Pago:', err);
  }
}

function getSigningSecret(): string {
  return (
    process.env.MERCADOPAGO_ENCRYPTION_KEY?.trim() ||
    process.env.CLINICA_AUTH_SECRET?.trim() ||
    'clinica-privada-secret-2026-b8e7c1f9d3a4e502b6fa884c01d927e1'
  );
}

function getAesKey(): Buffer {
  return createHash('sha256').update(getSigningSecret()).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptSecret(encoded: string | null | undefined): string | null {
  if (!encoded) return null;
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', getAesKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function getMpClientId(): string {
  return (process.env.MERCADOPAGO_CLIENT_ID || process.env.MERCADOPAGO_APP_ID || '').trim();
}

export function getMpClientSecret(): string {
  return (process.env.MERCADOPAGO_CLIENT_SECRET || '').trim();
}

export function isMercadoPagoPlatformConfigured(): boolean {
  return Boolean(getMpClientId() && getMpClientSecret());
}

export function isPkceEnabled(): boolean {
  const flag = (process.env.MERCADOPAGO_USE_PKCE || '').trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

export function resolveAppBaseUrl(request?: Request): string {
  if (request) {
    try {
      const reqUrl = new URL(request.url);
      if (reqUrl.hostname === 'localhost' || reqUrl.hostname === '127.0.0.1') {
        return reqUrl.origin.replace(/\/+$/, '');
      }
      const envUrl = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
      if (envUrl) return envUrl;
      const fwdHost = request.headers.get('x-forwarded-host') || request.headers.get('host');
      const fwdProto = request.headers.get('x-forwarded-proto') || reqUrl.protocol.replace(':', '') || 'https';
      if (fwdHost) return `${fwdProto}://${fwdHost}`.replace(/\/+$/, '');
      return reqUrl.origin.replace(/\/+$/, '');
    } catch {
      // fall through
    }
  }
  const envUrl = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  if (envUrl) return envUrl;
  const vercelUrl = (process.env.VERCEL_URL || '').trim();
  if (vercelUrl) return `https://${vercelUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
  return 'http://localhost:3000';
}

export function getMercadoPagoRedirectUri(request?: Request): string {
  const override = (process.env.MERCADOPAGO_REDIRECT_URI || '').trim();
  if (override) return override;
  return `${resolveAppBaseUrl(request)}/api/admin/mercadopago/callback`;
}

export function getMercadoPagoWebhookUrl(request?: Request): string {
  return `${resolveAppBaseUrl(request)}/api/webhooks/mercadopago`;
}

type OAuthStatePayload = {
  clinicId: string;
  userId: string;
  nonce: string;
  returnTo: string;
  codeVerifier?: string;
  redirectUri: string;
  expiresAt: number;
};

function signPayload(data: string): string {
  return createHmac('sha256', getSigningSecret()).update(data).digest('base64url');
}

export function createOAuthStateToken(params: {
  userId: string;
  returnTo: string;
  redirectUri: string;
}): { stateToken: string; nonce: string; codeChallenge?: string } {
  const nonce = randomBytes(16).toString('base64url');
  let codeVerifier: string | undefined;
  let codeChallenge: string | undefined;

  if (isPkceEnabled()) {
    codeVerifier = randomBytes(32).toString('base64url');
    codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  }

  const payload: OAuthStatePayload = {
    clinicId: IDS.clinic,
    userId: params.userId,
    nonce,
    returnTo: params.returnTo,
    codeVerifier,
    redirectUri: params.redirectUri,
    expiresAt: Date.now() + 15 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signPayload(`mp_oauth:${encoded}`);
  return {
    stateToken: `${encoded}.${sig}`,
    nonce,
    codeChallenge,
  };
}

export function verifyOAuthStateToken(stateToken: string | null | undefined): OAuthStatePayload | null {
  if (!stateToken) return null;
  const [encoded, sig] = stateToken.split('.');
  if (!encoded || !sig) return null;
  const expected = signPayload(`mp_oauth:${encoded}`);
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as OAuthStatePayload;
    if (!parsed || parsed.expiresAt < Date.now() || parsed.clinicId !== IDS.clinic) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createPublicCheckoutToken(paymentId: string): string {
  const payload = {
    paymentId,
    clinicId: IDS.clinic,
    expiresAt: Date.now() + 48 * 60 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signPayload(`mp_checkout:${encoded}`);
  return `${encoded}.${sig}`;
}

export function verifyPublicCheckoutToken(paymentId: string, token: string | null | undefined): boolean {
  if (!token || !paymentId) return false;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return false;
  const expected = signPayload(`mp_checkout:${encoded}`);
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      paymentId?: string;
      clinicId?: string;
      expiresAt?: number;
    };
    return (
      parsed.paymentId === paymentId &&
      parsed.clinicId === IDS.clinic &&
      typeof parsed.expiresAt === 'number' &&
      parsed.expiresAt > Date.now()
    );
  } catch {
    return false;
  }
}

export function buildMercadoPagoAuthorizeUrl(params: {
  redirectUri: string;
  state: string;
  codeChallenge?: string;
}): string {
  const url = new URL(MP_AUTH_BASE);
  url.searchParams.set('client_id', getMpClientId());
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('platform_id', 'mp');
  url.searchParams.set('state', params.state);
  url.searchParams.set('redirect_uri', params.redirectUri);
  if (params.codeChallenge) {
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

type MpOAuthTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  user_id?: number | string;
  public_key?: string;
  live_mode?: boolean;
  message?: string;
  error?: string;
  error_description?: string;
};

type MpUserMeResponse = {
  id?: number | string;
  nickname?: string;
  email?: string;
  first_name?: string;
  last_name?: string;
};

export async function exchangeMercadoPagoCode(params: {
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  actorUserId?: string;
  clientMeta?: { ip?: string; userAgent?: string };
}): Promise<MercadoPagoAdminStatus['connection']> {
  await ensureMercadoPagoTables();
  if (!isMercadoPagoPlatformConfigured()) {
    throw new Error('As credenciais da aplicação Mercado Pago (CLIENT_ID / CLIENT_SECRET) não estão configuradas no servidor.');
  }

  const body: Record<string, string> = {
    client_id: getMpClientId(),
    client_secret: getMpClientSecret(),
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
  };
  if (params.codeVerifier) {
    body.code_verifier = params.codeVerifier;
  }

  const tokenRes = await fetch(`${MP_API_BASE}/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as MpOAuthTokenResponse;
  if (!tokenRes.ok || !tokenJson.access_token) {
    const detail = tokenJson.error_description || tokenJson.message || tokenJson.error || `HTTP ${tokenRes.status}`;
    throw new Error(`Falha ao validar autorização com o Mercado Pago: ${detail}`);
  }

  let profile: MpUserMeResponse = {};
  try {
    const meRes = await fetch(`${MP_API_BASE}/users/me`, {
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        Accept: 'application/json',
      },
    });
    if (meRes.ok) {
      profile = (await meRes.json().catch(() => ({}))) as MpUserMeResponse;
    }
  } catch {
    // non-fatal; OAuth user_id still identifies the account
  }

  const nowIso = new Date().toISOString();
  const expiresInSec = Number(tokenJson.expires_in || 15_552_000);
  const expiresAtIso = new Date(Date.now() + expiresInSec * 1000).toISOString();
  const mpUserId = String(profile.id || tokenJson.user_id || '');
  const liveMode = tokenJson.live_mode === false ? 0 : 1;

  const db = getDatabase();
  await db.prepare(`
    INSERT INTO clinic_mercadopago_connections (
      clinic_id, connected, mp_user_id, mp_nickname, mp_email, mp_first_name, mp_last_name,
      mp_public_key, access_token_enc, refresh_token_enc, token_type, scope,
      expires_at, live_mode, connected_at, disconnected_at, updated_at
    ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    ON CONFLICT(clinic_id) DO UPDATE SET
      connected = 1,
      mp_user_id = excluded.mp_user_id,
      mp_nickname = excluded.mp_nickname,
      mp_email = excluded.mp_email,
      mp_first_name = excluded.mp_first_name,
      mp_last_name = excluded.mp_last_name,
      mp_public_key = excluded.mp_public_key,
      access_token_enc = excluded.access_token_enc,
      refresh_token_enc = excluded.refresh_token_enc,
      token_type = excluded.token_type,
      scope = excluded.scope,
      expires_at = excluded.expires_at,
      live_mode = excluded.live_mode,
      connected_at = excluded.connected_at,
      disconnected_at = NULL,
      updated_at = excluded.updated_at
  `).run(
    IDS.clinic,
    mpUserId || null,
    profile.nickname || null,
    profile.email || null,
    profile.first_name || null,
    profile.last_name || null,
    tokenJson.public_key || null,
    encryptSecret(tokenJson.access_token),
    tokenJson.refresh_token ? encryptSecret(tokenJson.refresh_token) : null,
    tokenJson.token_type || 'Bearer',
    tokenJson.scope || null,
    expiresAtIso,
    liveMode,
    nowIso,
    nowIso
  );

  await db
    .prepare(
      `UPDATE clinic_settings
       SET payment_gateway_configured = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE clinic_id = ?`
    )
    .run(IDS.clinic)
    .catch(() => null);

  await recordAuditLog({
    clinicId: IDS.clinic,
    actorType: 'admin',
    actorId: params.actorUserId || null,
    actorName: 'Administração',
    category: 'financeiro',
    action: 'gateway_mercadopago_conectado',
    title: 'Gateway Mercado Pago Conectado (1 Clique)',
    description: `Conta Mercado Pago conectada via OAuth 2.0 (${profile.nickname || profile.email || mpUserId || 'Conta autorizada'}).`,
    severity: 'info',
    ipAddress: params.clientMeta?.ip,
    userAgent: params.clientMeta?.userAgent,
    details: {
      mpUserId,
      mpNickname: profile.nickname || null,
      mpEmail: profile.email || null,
      liveMode: liveMode === 1,
    },
  }).catch(() => null);

  const status = await getMercadoPagoAdminStatus();
  return status.connection;
}

export async function disconnectMercadoPago(
  actorUserId?: string,
  clientMeta?: { ip?: string; userAgent?: string }
): Promise<void> {
  await ensureMercadoPagoTables();
  const db = getDatabase();
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `UPDATE clinic_mercadopago_connections
       SET connected = 0,
           access_token_enc = NULL,
           refresh_token_enc = NULL,
           disconnected_at = ?,
           updated_at = ?
       WHERE clinic_id = ?`
    )
    .run(nowIso, nowIso, IDS.clinic);

  await db
    .prepare(
      `UPDATE clinic_settings
       SET payment_gateway_configured = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE clinic_id = ?`
    )
    .run(IDS.clinic)
    .catch(() => null);

  await recordAuditLog({
    clinicId: IDS.clinic,
    actorType: 'admin',
    actorId: actorUserId || null,
    actorName: 'Administração',
    category: 'financeiro',
    action: 'gateway_mercadopago_desconectado',
    title: 'Gateway Mercado Pago Desconectado',
    description: 'A conta do Mercado Pago foi desconectada nas Configurações.',
    severity: 'aviso',
    ipAddress: clientMeta?.ip,
    userAgent: clientMeta?.userAgent,
  }).catch(() => null);
}

export async function getMercadoPagoAdminStatus(request?: Request): Promise<MercadoPagoAdminStatus> {
  await ensureMercadoPagoTables();
  const db = getDatabase();
  const row = (await db
    .prepare(
      `SELECT connected, mp_user_id, mp_nickname, mp_email, mp_first_name, mp_last_name,
              mp_public_key, live_mode, expires_at, connected_at, disconnected_at,
              last_webhook_at, updated_at
       FROM clinic_mercadopago_connections
       WHERE clinic_id = ?`
    )
    .get(IDS.clinic)) as
    | {
        connected: number;
        mp_user_id: string | null;
        mp_nickname: string | null;
        mp_email: string | null;
        mp_first_name: string | null;
        mp_last_name: string | null;
        mp_public_key: string | null;
        live_mode: number;
        expires_at: string | null;
        connected_at: string | null;
        disconnected_at: string | null;
        last_webhook_at: string | null;
        updated_at: string | null;
      }
    | undefined;

  return {
    platformConfigured: isMercadoPagoPlatformConfigured(),
    pkceEnabled: isPkceEnabled(),
    redirectUri: getMercadoPagoRedirectUri(request),
    webhookUrl: getMercadoPagoWebhookUrl(request),
    connection: {
      connected: Boolean(row && Number(row.connected) === 1),
      mpUserId: row?.mp_user_id ?? null,
      mpNickname: row?.mp_nickname ?? null,
      mpEmail: row?.mp_email ?? null,
      mpFirstName: row?.mp_first_name ?? null,
      mpLastName: row?.mp_last_name ?? null,
      publicKey:
        row?.mp_public_key ||
        (process.env.NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY || process.env.MERCADOPAGO_PUBLIC_KEY || '').trim() ||
        null,
      liveMode: row ? Number(row.live_mode ?? 1) === 1 : true,
      expiresAt: row?.expires_at ?? null,
      connectedAt: row?.connected_at ?? null,
      disconnectedAt: row?.disconnected_at ?? null,
      lastWebhookAt: row?.last_webhook_at ?? null,
      updatedAt: row?.updated_at ?? null,
    },
  };
}

export async function getMercadoPagoPublicKey(): Promise<string | null> {
  await ensureMercadoPagoTables();
  try {
    const db = getDatabase();
    const row = (await db
      .prepare('SELECT connected, mp_public_key FROM clinic_mercadopago_connections WHERE clinic_id = ?')
      .get(IDS.clinic)) as { connected?: number; mp_public_key?: string | null } | undefined;
    if (!row || Number(row.connected) !== 1) return null;
    return (
      row.mp_public_key ||
      (process.env.NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY || process.env.MERCADOPAGO_PUBLIC_KEY || '').trim() ||
      null
    );
  } catch {
    return null;
  }
}

export async function getMercadoPagoPublicStatus(): Promise<MercadoPagoConnectionPublic> {
  await ensureMercadoPagoTables();
  try {
    const db = getDatabase();
    const row = (await db
      .prepare('SELECT connected, access_token_enc FROM clinic_mercadopago_connections WHERE clinic_id = ?')
      .get(IDS.clinic)) as { connected?: number; access_token_enc?: string | null } | undefined;

    const isConnected = Boolean(row && Number(row.connected) === 1 && row.access_token_enc);
    return {
      connected: isConnected,
      provider: isConnected ? 'mercadopago' : null,
      pixEnabled: isConnected,
      cardEnabled: isConnected,
    };
  } catch {
    return { connected: false, provider: null, pixEnabled: false, cardEnabled: false };
  }
}

async function getValidAccessToken(forceRefresh = false): Promise<string> {
  await ensureMercadoPagoTables();
  const db = getDatabase();
  const row = (await db
    .prepare(
      `SELECT connected, access_token_enc, refresh_token_enc, expires_at
       FROM clinic_mercadopago_connections
       WHERE clinic_id = ?`
    )
    .get(IDS.clinic)) as
    | {
        connected: number;
        access_token_enc: string | null;
        refresh_token_enc: string | null;
        expires_at: string | null;
      }
    | undefined;

  if (!row || Number(row.connected) !== 1) {
    throw new Error('Mercado Pago não está conectado no sistema.');
  }

  const accessToken = decryptSecret(row.access_token_enc);
  const refreshToken = decryptSecret(row.refresh_token_enc);

  const expiresAtMs = row.expires_at ? new Date(row.expires_at).getTime() : 0;
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const needsRefresh = forceRefresh || !accessToken || !expiresAtMs || expiresAtMs - Date.now() < sevenDaysMs;

  if (!needsRefresh && accessToken) {
    return accessToken;
  }

  if (refreshToken && isMercadoPagoPlatformConfigured()) {
    const refreshRes = await fetch(`${MP_API_BASE}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: getMpClientId(),
        client_secret: getMpClientSecret(),
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });

    const refreshed = (await refreshRes.json().catch(() => ({}))) as MpOAuthTokenResponse;
    if (refreshRes.ok && refreshed.access_token) {
      const nowIso = new Date().toISOString();
      const expiresInSec = Number(refreshed.expires_in || 15_552_000);
      const nextExpiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();

      await db
        .prepare(
          `UPDATE clinic_mercadopago_connections
           SET access_token_enc = ?,
               refresh_token_enc = COALESCE(?, refresh_token_enc),
               mp_public_key = COALESCE(?, mp_public_key),
               expires_at = ?,
               updated_at = ?
           WHERE clinic_id = ?`
        )
        .run(
          encryptSecret(refreshed.access_token),
          refreshed.refresh_token ? encryptSecret(refreshed.refresh_token) : null,
          refreshed.public_key || null,
          nextExpiresAt,
          nowIso,
          IDS.clinic
        );

      return refreshed.access_token;
    }

    if (refreshed.error === 'invalid_grant' || refreshRes.status === 400 || refreshRes.status === 401) {
      await disconnectMercadoPago().catch(() => null);
      throw new Error('A autorização do Mercado Pago expirou ou foi revogada. Reconecte nas Configurações.');
    }
  }

  if (accessToken && !forceRefresh) {
    return accessToken;
  }

  throw new Error('Token do Mercado Pago indisponível. Reconecte a conta nas Configurações.');
}

export async function mpFetchJson<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    idempotencyKey?: string;
    extraHeaders?: Record<string, string>;
  } = {}
): Promise<{ ok: boolean; status: number; data: T }> {
  let token = await getValidAccessToken(false);

  const execute = async (bearer: string) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/json',
      ...(options.extraHeaders || {}),
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.idempotencyKey) {
      headers['X-Idempotency-Key'] = options.idempotencyKey;
    }
    const res = await fetch(`${MP_API_BASE}${path}`, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { ok: res.ok, status: res.status, data };
  };

  let response = await execute(token);
  if (response.status === 401) {
    token = await getValidAccessToken(true);
    response = await execute(token);
  }
  return response;
}

type InvoiceContext = {
  id: string;
  clientId: string | null;
  appointmentId: string | null;
  groupEnrollmentId: string | null;
  description: string;
  amountCents: number;
  paidAmountCents: number;
  remainingAmountCents: number;
  status: string;
  clientName: string;
  clientEmail: string;
  clientCpf: string | null;
  serviceName: string | null;
};

export function sanitizeEmail(raw: string | null | undefined): string {
  const clean = (raw || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return clean;
  return 'paciente@camilaintegrativa.com.br';
}

export function splitFullName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: 'Paciente', lastName: 'Clínica' };
  if (parts.length === 1) return { firstName: parts[0], lastName: 'Integrativa' };
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  };
}

async function getInvoiceContext(paymentId: string): Promise<InvoiceContext | null> {
  const db = getDatabase();
  const row = (await db
    .prepare(
      `SELECT p.id, p.client_id, p.appointment_id, p.description, p.amount_cents,
              p.paid_amount_cents, p.remaining_amount_cents, p.status,
              c.name AS client_name, c.email AS client_email,
              s.name AS service_name,
              (SELECT cr.cpf FROM client_records cr WHERE cr.client_id = p.client_id LIMIT 1) AS client_cpf,
              (SELECT gse.id FROM group_session_enrollments gse WHERE gse.payment_id = p.id LIMIT 1) AS group_enrollment_id
       FROM client_payments p
       LEFT JOIN clients c ON c.id = p.client_id
       LEFT JOIN services s ON s.id = p.service_id
       WHERE p.id = ? AND p.clinic_id = ?`
    )
    .get(paymentId, IDS.clinic)) as
    | {
        id: string;
        client_id: string | null;
        appointment_id: string | null;
        description: string | null;
        amount_cents: number;
        paid_amount_cents: number;
        remaining_amount_cents: number;
        status: string;
        client_name: string | null;
        client_email: string | null;
        service_name: string | null;
        client_cpf: string | null;
        group_enrollment_id: string | null;
      }
    | undefined;

  if (!row) return null;
  const total = Number(row.amount_cents ?? 0);
  const paid = Number(row.paid_amount_cents ?? 0);
  const remaining = Number(row.remaining_amount_cents ?? Math.max(0, total - paid));
  const cleanCpf = (row.client_cpf || '').replace(/\D/g, '');

  return {
    id: String(row.id),
    clientId: row.client_id ? String(row.client_id) : null,
    appointmentId: row.appointment_id ? String(row.appointment_id) : null,
    groupEnrollmentId: row.group_enrollment_id ? String(row.group_enrollment_id) : null,
    description: row.description ? String(row.description) : row.service_name ? String(row.service_name) : 'Atendimento Clínico',
    amountCents: total,
    paidAmountCents: paid,
    remainingAmountCents: remaining,
    status: String(row.status),
    clientName: row.client_name ? String(row.client_name) : 'Paciente',
    clientEmail: sanitizeEmail(row.client_email),
    clientCpf: cleanCpf.length === 11 ? cleanCpf : null,
    serviceName: row.service_name ? String(row.service_name) : null,
  };
}

export type MpPaymentPayload = {
  id?: number | string;
  status?: string;
  status_detail?: string;
  transaction_amount?: number;
  installments?: number;
  payment_method_id?: string;
  payment_type_id?: string;
  external_reference?: string;
  date_approved?: string | null;
  date_of_expiration?: string | null;
  transaction_details?: {
    total_paid_amount?: number;
    net_received_amount?: number;
    installment_amount?: number;
  };
  point_of_interaction?: {
    transaction_data?: {
      qr_code?: string;
      qr_code_base64?: string;
      ticket_url?: string;
    };
  };
  message?: string;
  error?: string;
  cause?: Array<{ description?: string; code?: string | number }>;
};

export async function createMercadoPagoPixOrder(
  paymentId: string,
  request?: Request
): Promise<MercadoPagoPixResult> {
  await ensureMercadoPagoTables();
  const invoice = await getInvoiceContext(paymentId);
  if (!invoice) throw new Error('Fatura não encontrada.');
  if (invoice.status === 'cancelado') throw new Error('Esta fatura foi cancelada.');
  if (invoice.remainingAmountCents <= 0 || invoice.status === 'pago') {
    throw new Error('Esta fatura já se encontra totalmente quitada.');
  }

  const db = getDatabase();
  const existing = (await db
    .prepare(
      `SELECT id, mp_payment_id, mp_status, mp_status_detail, amount_cents,
              qr_code, qr_code_base64, ticket_url, expires_at
       FROM mercadopago_payment_orders
       WHERE payment_id = ? AND clinic_id = ? AND method = 'pix'
         AND mp_status IN ('pending', 'in_process') AND amount_cents = ? AND qr_code IS NOT NULL
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(paymentId, IDS.clinic, invoice.remainingAmountCents)) as
    | {
        id: string;
        mp_payment_id: string | null;
        mp_status: string;
        mp_status_detail: string | null;
        amount_cents: number;
        qr_code: string | null;
        qr_code_base64: string | null;
        ticket_url: string | null;
        expires_at: string | null;
      }
    | undefined;

  const twoMinMs = 2 * 60 * 1000;
  const existingValid =
    existing &&
    existing.qr_code &&
    existing.mp_payment_id &&
    (!existing.expires_at || new Date(existing.expires_at).getTime() > Date.now() + twoMinMs);

  if (existingValid && existing.qr_code && existing.mp_payment_id) {
    return {
      orderId: existing.id,
      mpPaymentId: existing.mp_payment_id,
      status: existing.mp_status,
      statusDetail: existing.mp_status_detail,
      amountCents: existing.amount_cents,
      qrCode: existing.qr_code,
      qrCodeBase64: existing.qr_code_base64,
      ticketUrl: existing.ticket_url,
      expiresAt: existing.expires_at,
    };
  }

  const { firstName, lastName } = splitFullName(invoice.clientName);
  const webhookUrl = getMercadoPagoWebhookUrl(request);
  const isLocalWebhook = webhookUrl.includes('localhost') || webhookUrl.includes('127.0.0.1');

  const requestBody: Record<string, unknown> = {
    transaction_amount: Number((invoice.remainingAmountCents / 100).toFixed(2)),
    description: `Clínica Camila Machado - ${invoice.description}`.slice(0, 200),
    payment_method_id: 'pix',
    external_reference: invoice.id,
    payer: {
      email: invoice.clientEmail,
      first_name: firstName,
      last_name: lastName,
      ...(invoice.clientCpf
        ? {
            identification: {
              type: 'CPF',
              number: invoice.clientCpf,
            },
          }
        : {}),
    },
  };
  if (!isLocalWebhook) {
    requestBody.notification_url = `${webhookUrl}?clinic_id=${encodeURIComponent(IDS.clinic)}`;
  }

  const res = await mpFetchJson<MpPaymentPayload>('/v1/payments', {
    method: 'POST',
    body: requestBody,
    idempotencyKey: randomUUID(),
  });

  const txData = res.data?.point_of_interaction?.transaction_data;
  if (!res.ok || !res.data?.id || !txData?.qr_code) {
    const causeMsg = res.data?.cause?.[0]?.description;
    throw new Error(
      `Não foi possível gerar o PIX no Mercado Pago: ${causeMsg || res.data?.message || res.data?.error || `HTTP ${res.status}`}`
    );
  }

  const orderId = randomUUID();
  const nowIso = new Date().toISOString();
  const mpPaymentId = String(res.data.id);
  const expiresAt = res.data.date_of_expiration || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  await db.prepare(
    `INSERT INTO mercadopago_payment_orders (
      id, clinic_id, payment_id, client_id, appointment_id, group_enrollment_id,
      method, amount_cents, mp_payment_id, mp_status, mp_status_detail,
      qr_code, qr_code_base64, ticket_url, expires_at, raw_status_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'pix', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    orderId,
    IDS.clinic,
    invoice.id,
    invoice.clientId,
    invoice.appointmentId,
    invoice.groupEnrollmentId,
    invoice.remainingAmountCents,
    mpPaymentId,
    String(res.data.status || 'pending'),
    res.data.status_detail || null,
    txData.qr_code,
    txData.qr_code_base64 || null,
    txData.ticket_url || null,
    expiresAt,
    JSON.stringify({ status: res.data.status, status_detail: res.data.status_detail }),
    nowIso,
    nowIso
  );

  return {
    orderId,
    mpPaymentId,
    status: String(res.data.status || 'pending'),
    statusDetail: res.data.status_detail || null,
    amountCents: invoice.remainingAmountCents,
    qrCode: txData.qr_code,
    qrCodeBase64: txData.qr_code_base64 || null,
    ticketUrl: txData.ticket_url || null,
    expiresAt,
  };
}

type MpPreferenceResponse = {
  id?: string;
  init_point?: string;
  sandbox_init_point?: string;
  message?: string;
  error?: string;
};

export async function createMercadoPagoCardPreference(
  paymentId: string,
  backUrls: { success: string; pending: string; failure: string },
  request?: Request
): Promise<MercadoPagoCardCheckoutResult> {
  await ensureMercadoPagoTables();
  const invoice = await getInvoiceContext(paymentId);
  if (!invoice) throw new Error('Fatura não encontrada.');
  if (invoice.status === 'cancelado') throw new Error('Esta fatura foi cancelada.');
  if (invoice.remainingAmountCents <= 0 || invoice.status === 'pago') {
    throw new Error('Esta fatura já se encontra totalmente quitada.');
  }

  const webhookUrl = getMercadoPagoWebhookUrl(request);
  const isLocalWebhook = webhookUrl.includes('localhost') || webhookUrl.includes('127.0.0.1');
  const isHttpsReturn = backUrls.success.startsWith('https://');

  const preferenceBody: Record<string, unknown> = {
    items: [
      {
        id: invoice.id,
        title: `Clínica Camila Machado - ${invoice.description}`.slice(0, 120),
        quantity: 1,
        currency_id: 'BRL',
        unit_price: Number((invoice.remainingAmountCents / 100).toFixed(2)),
      },
    ],
    payer: {
      name: invoice.clientName,
      email: invoice.clientEmail,
    },
    external_reference: invoice.id,
    back_urls: backUrls,
    ...(isHttpsReturn ? { auto_return: 'approved' } : {}),
    payment_methods: {
      excluded_payment_types: [{ id: 'ticket' }],
      installments: 12,
    },
    statement_descriptor: 'CAMILA MACHADO',
  };

  if (!isLocalWebhook) {
    preferenceBody.notification_url = `${webhookUrl}?clinic_id=${encodeURIComponent(IDS.clinic)}`;
  }

  const res = await mpFetchJson<MpPreferenceResponse>('/checkout/preferences', {
    method: 'POST',
    body: preferenceBody,
  });

  if (!res.ok || !res.data?.id || !res.data?.init_point) {
    throw new Error(
      `Não foi possível abrir o checkout de cartão: ${res.data?.message || res.data?.error || `HTTP ${res.status}`}`
    );
  }

  const orderId = randomUUID();
  const nowIso = new Date().toISOString();
  const db = getDatabase();

  await db.prepare(
    `INSERT INTO mercadopago_payment_orders (
      id, clinic_id, payment_id, client_id, appointment_id, group_enrollment_id,
      method, amount_cents, mp_preference_id, mp_status, init_point, raw_status_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'checkout_pro', ?, ?, 'pending', ?, ?, ?, ?)`
  ).run(
    orderId,
    IDS.clinic,
    invoice.id,
    invoice.clientId,
    invoice.appointmentId,
    invoice.groupEnrollmentId,
    invoice.remainingAmountCents,
    res.data.id,
    res.data.init_point,
    JSON.stringify({ preferenceId: res.data.id }),
    nowIso,
    nowIso
  );

  return {
    orderId,
    preferenceId: res.data.id,
    initPoint: res.data.init_point,
    amountCents: invoice.remainingAmountCents,
  };
}

export function mapMpMethodToClinicMethod(mpMethodId?: string | null, mpTypeId?: string | null): string {
  const m = (mpMethodId || '').toLowerCase();
  const t = (mpTypeId || '').toLowerCase();
  if (m === 'pix' || t === 'bank_transfer') return 'pix';
  if (t === 'debit_card') return 'cartao_debito';
  if (t === 'credit_card' || t === 'prepaid_card') return 'cartao_credito';
  return 'cartao';
}

async function settleApprovedMercadoPagoInvoice(params: {
  paymentId: string;
  mpPaymentId: string;
  mpStatus: string;
  mpStatusDetail: string | null;
  transactionAmount?: number;
  mpMethodId?: string | null;
  mpTypeId?: string | null;
  dateApproved?: string | null;
}): Promise<boolean> {
  const db = getDatabase();
  const nowIso = new Date().toISOString();
  const paidAtIso = params.dateApproved ? new Date(params.dateApproved).toISOString() : nowIso;
  const clinicMethod = mapMpMethodToClinicMethod(params.mpMethodId, params.mpTypeId);

  type SettlementInvoiceRow = {
    id: string;
    client_id: string | null;
    appointment_id: string | null;
    description: string | null;
    amount_cents: number;
    paid_amount_cents: number;
    remaining_amount_cents: number;
    status: string;
    client_name: string | null;
    client_phone: string | null;
    service_name: string | null;
  };

  const settlement = await db.transaction(async (): Promise<{
    settledAmountCents: number;
    newRemaining: number;
    totalAmountCents: number;
    appointmentConfirmed: boolean;
    invoiceRow: SettlementInvoiceRow;
  } | null> => {
    const existingOrderForMp = (await db
      .prepare(
        `SELECT id, payment_id
         FROM mercadopago_payment_orders
         WHERE clinic_id = ? AND mp_payment_id = ?
         LIMIT 1`
      )
      .get(IDS.clinic, params.mpPaymentId)) as { id: string; payment_id: string } | undefined;

    if (existingOrderForMp) {
      await db
        .prepare(
          `UPDATE mercadopago_payment_orders
           SET mp_status = ?, mp_status_detail = ?, paid_at = COALESCE(paid_at, ?), updated_at = ?
           WHERE id = ?`
        )
        .run(params.mpStatus, params.mpStatusDetail, paidAtIso, nowIso, existingOrderForMp.id);
    }

    const row = (await db
      .prepare(
        `SELECT p.id, p.client_id, p.appointment_id, p.description, p.amount_cents,
                p.paid_amount_cents, p.remaining_amount_cents, p.status,
                c.name AS client_name, c.phone AS client_phone,
                s.name AS service_name
         FROM client_payments p
         LEFT JOIN clients c ON c.id = p.client_id
         LEFT JOIN services s ON s.id = p.service_id
         WHERE p.id = ? AND p.clinic_id = ?`
      )
      .get(params.paymentId, IDS.clinic)) as SettlementInvoiceRow | undefined;

    if (!row) return null;

    const totalAmountCents = Number(row.amount_cents ?? 0);
    const currentPaid = Number(row.paid_amount_cents ?? 0);
    const currentRemaining = Number(row.remaining_amount_cents ?? Math.max(0, totalAmountCents - currentPaid));

    if (currentRemaining <= 0 || row.status === 'pago') {
      return null;
    }

    const alreadyRecordedTx = (await db
      .prepare(
        `SELECT id FROM payment_transactions
         WHERE clinic_id = ? AND payment_id = ? AND notes LIKE ?
         LIMIT 1`
      )
      .get(IDS.clinic, params.paymentId, `%[MP:${params.mpPaymentId}]%`)) as { id: string } | undefined;

    if (alreadyRecordedTx) {
      return null;
    }

    const mpAmountCents = Math.round(Number(params.transactionAmount || 0) * 100);
    const settledAmountCents = Math.min(currentRemaining, Math.max(1, mpAmountCents > 0 ? mpAmountCents : currentRemaining));

    const newPaid = currentPaid + settledAmountCents;
    const newRemaining = Math.max(0, totalAmountCents - newPaid);
    const newStatus = newRemaining === 0 ? 'pago' : 'parcial';

    await db
      .prepare(
        `UPDATE client_payments
         SET paid_amount_cents = ?,
             remaining_amount_cents = ?,
             status = ?,
             payment_method = ?,
             paid_at = ?,
             updated_at = ?
         WHERE id = ? AND clinic_id = ?`
      )
      .run(newPaid, newRemaining, newStatus, clinicMethod, paidAtIso, nowIso, params.paymentId, IDS.clinic);

    if (row.client_id) {
      await db
        .prepare(
          `INSERT INTO payment_transactions (
             id, clinic_id, payment_id, client_id, amount_cents, payment_method, paid_at, notes, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          randomUUID(),
          IDS.clinic,
          params.paymentId,
          row.client_id,
          settledAmountCents,
          clinicMethod,
          paidAtIso,
          `Pagamento aprovado automaticamente via Mercado Pago [MP:${params.mpPaymentId}]`,
          nowIso
        );
    }

    let appointmentConfirmed = false;
    if (row.appointment_id) {
      const aptRes = await db
        .prepare(
          `UPDATE appointments
           SET status = 'confirmado', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ? AND clinic_id = ? AND status = 'solicitado'`
        )
        .run(row.appointment_id, IDS.clinic);
      appointmentConfirmed = Number(aptRes.changes) > 0;
    }

    await db
      .prepare(
        `UPDATE group_session_enrollments
         SET payment_status = 'pago', paid_at = ?, payment_method = ?
         WHERE payment_id = ?`
      )
      .run(paidAtIso, clinicMethod, params.paymentId)
      .catch(() => null);

    return {
      settledAmountCents,
      newRemaining,
      totalAmountCents,
      appointmentConfirmed,
      invoiceRow: row,
    };
  });

  if (!settlement) {
    return false;
  }

  const { settledAmountCents, newRemaining, totalAmountCents, appointmentConfirmed, invoiceRow } = settlement;

  // Notificações e Auditoria pós-commit (não bloqueantes)
  await recordAuditLog({
    clinicId: IDS.clinic,
    actorType: 'sistema',
    actorName: 'Mercado Pago',
    category: 'financeiro',
    action: 'pagamento_mercadopago_aprovado',
    title: 'Pagamento Automático Aprovado (Mercado Pago)',
    description: `Recebimento automático de R$ ${(settledAmountCents / 100).toFixed(2)} (${clinicMethod.toUpperCase()}) para ${invoiceRow.client_name || 'Paciente'} — Transação MP #${params.mpPaymentId}.`,
    severity: 'info',
    details: {
      paymentId: params.paymentId,
      mpPaymentId: params.mpPaymentId,
      clientId: invoiceRow.client_id,
      amountCents: settledAmountCents,
      remainingCents: newRemaining,
      method: clinicMethod,
    },
  }).catch(() => null);

  if (invoiceRow.client_id && invoiceRow.client_phone) {
    await triggerPaymentIdentifiedReminder({
      paymentId: params.paymentId,
      clientId: invoiceRow.client_id,
      clientName: invoiceRow.client_name || 'Cliente',
      clientPhone: invoiceRow.client_phone,
      serviceName: invoiceRow.service_name || invoiceRow.description || 'Atendimento Clínico',
      description: invoiceRow.description,
      amountPaidNowCents: settledAmountCents,
      totalInvoiceNetCents: totalAmountCents,
      remainingCents: newRemaining,
      paymentMethod: clinicMethod,
    }).catch(() => null);
  }

  await notifyAdminConfirmedPayment({
    paymentId: params.paymentId,
    clientName: invoiceRow.client_name || 'Paciente',
    amountCents: settledAmountCents,
    paymentMethod: clinicMethod,
    serviceName: invoiceRow.service_name || invoiceRow.description,
  }).catch(() => null);

  if (invoiceRow.client_id) {
    try {
      const payPushCfg = await getPushConfig('client_payment_confirmed');
      if (payPushCfg.enabled) {
        const amountStr = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(settledAmountCents / 100);
        const methodClean = clinicMethod.toUpperCase();
        await sendOneSignalPush({
          title: renderPushTemplate(payPushCfg.title, {
            paciente: (invoiceRow.client_name || 'Paciente').split(' ')[0],
            valor: amountStr,
            metodo: methodClean,
          }),
          message: renderPushTemplate(payPushCfg.message, {
            paciente: (invoiceRow.client_name || 'Paciente').split(' ')[0],
            valor: amountStr,
            metodo: methodClean,
          }),
          url: '/cliente?tab=pagamentos',
          target: { type: 'client', clientId: invoiceRow.client_id },
          data: { type: 'payment_confirmed', paymentId: params.paymentId },
        }).catch(() => null);
      }

      if (appointmentConfirmed && invoiceRow.appointment_id) {
        const aptPushCfg = await getPushConfig('client_appointment_confirmed');
        if (aptPushCfg.enabled) {
          const apt = (await db
            .prepare(
              `SELECT a.start_at, a.modality, COALESCE(s.name, 'Atendimento') AS service_name
               FROM appointments a
               LEFT JOIN services s ON s.id = a.service_id
               WHERE a.id = ?`
            )
            .get(invoiceRow.appointment_id)) as { start_at: string; modality: string; service_name: string } | undefined;

          if (apt) {
            const d = new Date(apt.start_at);
            const dateFormatted = new Intl.DateTimeFormat('pt-BR', {
              timeZone: 'America/Sao_Paulo',
              day: '2-digit',
              month: '2-digit',
              year: 'numeric',
            }).format(d);
            const timeFormatted = new Intl.DateTimeFormat('pt-BR', {
              timeZone: 'America/Sao_Paulo',
              hour: '2-digit',
              minute: '2-digit',
            }).format(d);
            const modStr = apt.modality === 'online' ? 'Online' : 'Presencial';
            await sendOneSignalPush({
              title: renderPushTemplate(aptPushCfg.title, {
                paciente: (invoiceRow.client_name || 'Paciente').split(' ')[0],
                servico: apt.service_name,
                data: dateFormatted,
                horario: timeFormatted,
                modalidade: modStr,
              }),
              message: renderPushTemplate(aptPushCfg.message, {
                paciente: (invoiceRow.client_name || 'Paciente').split(' ')[0],
                servico: apt.service_name,
                data: dateFormatted,
                horario: timeFormatted,
                modalidade: modStr,
              }),
              url: '/cliente?tab=agendamentos',
              target: { type: 'client', clientId: invoiceRow.client_id },
              data: { type: 'appointment_confirmed', appointmentId: invoiceRow.appointment_id },
            }).catch(() => null);
          }
        }
      }
    } catch {
      // non-blocking
    }
  }

  return true;
}

export async function syncMercadoPagoPaymentByMpId(
  mpPaymentId: string,
  fromWebhook = false
): Promise<{ found: boolean; status: string | null; paymentId: string | null; settled: boolean }> {
  await ensureMercadoPagoTables();
  const res = await mpFetchJson<MpPaymentPayload>(`/v1/payments/${encodeURIComponent(mpPaymentId)}`);
  if (!res.ok || !res.data?.id) {
    return { found: false, status: null, paymentId: null, settled: false };
  }

  const db = getDatabase();
  const nowIso = new Date().toISOString();
  if (fromWebhook) {
    await db
      .prepare('UPDATE clinic_mercadopago_connections SET last_webhook_at = ?, updated_at = ? WHERE clinic_id = ?')
      .run(nowIso, nowIso, IDS.clinic)
      .catch(() => null);
  }

  const mpStatus = String(res.data.status || 'pending');
  const mpStatusDetail = res.data.status_detail || null;

  // Verificar se pertence a um Pedido de Link de Pagamento
  const extRef = res.data.external_reference ? String(res.data.external_reference) : '';
  try {
    const { syncPaymentLinkOrderFromMpPayload } = await import('./payment-links');
    const linkResult = await syncPaymentLinkOrderFromMpPayload(res.data);
    if (linkResult.handled) {
      return {
        found: true,
        status: mpStatus,
        paymentId: linkResult.paymentId,
        settled: linkResult.settled,
      };
    }
  } catch (err) {
    console.error('[mercadopago] Erro ao sincronizar pedido de link de pagamento:', err);
  }
  if (extRef.startsWith('PLORDER:')) {
    return { found: true, status: mpStatus, paymentId: null, settled: false };
  }

  const orderRow = (await db
    .prepare(
      `SELECT id, payment_id
       FROM mercadopago_payment_orders
       WHERE clinic_id = ? AND mp_payment_id = ?
       LIMIT 1`
    )
    .get(IDS.clinic, mpPaymentId)) as { id: string; payment_id: string } | undefined;

  const targetPaymentId = orderRow?.payment_id || (res.data.external_reference ? String(res.data.external_reference) : null);
  if (!targetPaymentId) {
    return { found: true, status: mpStatus, paymentId: null, settled: false };
  }

  if (orderRow) {
    await db
      .prepare(
        `UPDATE mercadopago_payment_orders
         SET mp_status = ?, mp_status_detail = ?, raw_status_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        mpStatus,
        mpStatusDetail,
        JSON.stringify({ status: mpStatus, status_detail: mpStatusDetail }),
        nowIso,
        orderRow.id
      );
  } else {
    // Registro criado via Checkout Pro Preference ainda sem mp_payment_id vinculado
    const prefOrder = (await db
      .prepare(
        `SELECT id FROM mercadopago_payment_orders
         WHERE clinic_id = ? AND payment_id = ? AND method = 'checkout_pro'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(IDS.clinic, targetPaymentId)) as { id: string } | undefined;

    if (prefOrder) {
      await db
        .prepare(
          `UPDATE mercadopago_payment_orders
           SET mp_payment_id = ?, mp_status = ?, mp_status_detail = ?, raw_status_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          mpPaymentId,
          mpStatus,
          mpStatusDetail,
          JSON.stringify({ status: mpStatus, status_detail: mpStatusDetail }),
          nowIso,
          prefOrder.id
        );
    }
  }

  let settled = false;
  if (mpStatus === 'approved') {
    settled = await settleApprovedMercadoPagoInvoice({
      paymentId: targetPaymentId,
      mpPaymentId,
      mpStatus,
      mpStatusDetail,
      transactionAmount: res.data.transaction_amount,
      mpMethodId: res.data.payment_method_id,
      mpTypeId: res.data.payment_type_id,
      dateApproved: res.data.date_approved,
    });
  }

  return { found: true, status: mpStatus, paymentId: targetPaymentId, settled };
}

export async function syncInvoiceMercadoPagoStatus(
  paymentId: string,
  hintMpPaymentId?: string | null
): Promise<MercadoPagoInvoiceSyncResult> {
  await ensureMercadoPagoTables();
  const db = getDatabase();

  let invoice = await getInvoiceContext(paymentId);
  if (!invoice) throw new Error('Fatura não encontrada.');

  if (invoice.status !== 'pago' && invoice.remainingAmountCents > 0) {
    const publicStatus = await getMercadoPagoPublicStatus();
    if (publicStatus.connected) {
      const candidateIds: string[] = [];
      if (hintMpPaymentId && /^\d+$/.test(hintMpPaymentId.trim())) {
        candidateIds.push(hintMpPaymentId.trim());
      }

      const recentOrders = (await db
        .prepare(
          `SELECT mp_payment_id, method
           FROM mercadopago_payment_orders
           WHERE clinic_id = ? AND payment_id = ?
           ORDER BY created_at DESC
           LIMIT 5`
        )
        .all(IDS.clinic, paymentId)) as Array<{ mp_payment_id: string | null; method: string }>;

      for (const ord of recentOrders) {
        if (ord.mp_payment_id && !candidateIds.includes(ord.mp_payment_id)) {
          candidateIds.push(ord.mp_payment_id);
        }
      }

      for (const candidateMpId of candidateIds) {
        const synced = await syncMercadoPagoPaymentByMpId(candidateMpId, false).catch(() => null);
        if (synced?.status === 'approved') break;
      }

      // Fallback para Checkout Pro caso ainda não haja mp_payment_id vinculado
      const refreshedCheck = await getInvoiceContext(paymentId);
      if (refreshedCheck && refreshedCheck.status !== 'pago') {
        const searchRes = await mpFetchJson<{ results?: MpPaymentPayload[] }>(
          `/v1/payments/search?external_reference=${encodeURIComponent(paymentId)}&sort=date_created&criteria=desc&limit=5`
        ).catch(() => null);
        const approved = searchRes?.ok
          ? (searchRes.data?.results || []).find((p) => p.status === 'approved' && p.id)
          : undefined;
        if (approved?.id) {
          await syncMercadoPagoPaymentByMpId(String(approved.id), false).catch(() => null);
        }
      }
    }
    invoice = (await getInvoiceContext(paymentId)) || invoice;
  }

  const rowAfter = (await db
    .prepare('SELECT payment_method, paid_at FROM client_payments WHERE id = ? AND clinic_id = ?')
    .get(paymentId, IDS.clinic)) as { payment_method?: string; paid_at?: string | null } | undefined;

  const latestOrder = (await db
    .prepare(
      `SELECT mp_status, mp_payment_id
       FROM mercadopago_payment_orders
       WHERE clinic_id = ? AND payment_id = ?
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(IDS.clinic, paymentId)) as { mp_status?: string | null; mp_payment_id?: string | null } | undefined;

  const isPaid = invoice.status === 'pago' || invoice.remainingAmountCents <= 0;
  return {
    paymentId: invoice.id,
    paid: isPaid,
    status: invoice.status,
    paidAmountCents: invoice.paidAmountCents,
    remainingAmountCents: invoice.remainingAmountCents,
    paymentMethod: rowAfter?.payment_method || 'pix',
    paidAt: rowAfter?.paid_at || null,
    mpStatus: latestOrder?.mp_status || null,
    mpPaymentId: latestOrder?.mp_payment_id || null,
  };
}

export function verifyMercadoPagoWebhookSignature(params: {
  xSignature: string | null;
  xRequestId: string | null;
  dataId: string | null;
}): { valid: boolean; reason?: string } {
  const secretKey = (process.env.MERCADOPAGO_WEBHOOK_SECRET || '').trim();
  if (!secretKey) {
    // Sem webhook secret configurado: aceita apenas se validado posteriormente via GET /v1/payments/{id}
    return { valid: true };
  }

  if (!params.xSignature || !params.xRequestId) {
    return { valid: false, reason: 'Cabeçalhos x-signature / x-request-id ausentes.' };
  }

  let ts: string | null = null;
  let receivedV1: string | null = null;
  for (const part of params.xSignature.split(',')) {
    const [k, v] = part.trim().split('=');
    if (k === 'ts') ts = v || null;
    else if (k === 'v1') receivedV1 = v || null;
  }
  if (!ts || !receivedV1) {
    return { valid: false, reason: 'Formato de x-signature inválido.' };
  }

  const manifestParts: string[] = [];
  if (params.dataId) {
    manifestParts.push(`id:${params.dataId.toLowerCase()}`);
  }
  manifestParts.push(`request-id:${params.xRequestId}`);
  manifestParts.push(`ts:${ts}`);
  const manifest = `${manifestParts.join(';')};`;

  const calculatedHex = createHmac('sha256', secretKey).update(manifest).digest('hex');
  try {
    const left = Buffer.from(calculatedHex, 'hex');
    const right = Buffer.from(receivedV1, 'hex');
    if (left.length !== right.length || !timingSafeEqual(left, right)) {
      return { valid: false, reason: 'Assinatura HMAC x-signature divergente.' };
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: 'Erro ao comparar assinatura x-signature.' };
  }
}
