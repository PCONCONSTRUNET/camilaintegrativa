export type MercadoPagoFeeSettings = {
  pixFeePercent: number;
  cardFeePercent: number;
  passFeesDefault: boolean;
  installmentExtraRates: Record<string, number> | null;
  updatedAt?: string | null;
};

export const DEFAULT_MERCADOPAGO_FEES: MercadoPagoFeeSettings = {
  pixFeePercent: 0.99,
  cardFeePercent: 4.98,
  passFeesDefault: true,
  installmentExtraRates: null,
};

export type FeeBreakdown = {
  baseCents: number;
  feeCents: number;
  totalCents: number;
};

export type InstallmentPlanOption = {
  installments: number;
  installmentRate: number;
  installmentAmountCents: number;
  totalAmountCents: number;
  hasInterest: boolean;
  recommendedMessage: string;
};

export type PaymentLinkOrderItem = {
  id: string;
  paymentLinkId: string;
  paymentId: string | null;
  clientId: string | null;
  method: string;
  installments: number;
  baseAmountCents: number;
  feeAmountCents: number;
  chargedAmountCents: number;
  totalWithInstallmentsCents: number | null;
  payerName: string;
  payerCpf: string;
  payerEmail: string | null;
  payerPhone: string | null;
  mpPaymentId: string | null;
  mpPaymentMethodId: string | null;
  mpStatus: string;
  mpStatusDetail: string | null;
  paidAt: string | null;
  settled: boolean;
  createdAt: string;
};

export type PaymentLinkItem = {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  amountCents: number;
  clientId: string | null;
  clientName: string | null;
  sourcePaymentId: string | null;
  allowPix: boolean;
  allowCard: boolean;
  allowInstallments: boolean;
  maxInstallments: number;
  passFeesToCustomer: boolean;
  pixFeePercent: number;
  cardFeePercent: number;
  singleUse: boolean;
  status: 'ativo' | 'pausado' | 'pago' | 'cancelado';
  paidCount: number;
  totalReceivedCents: number;
  lastPaidAt: string | null;
  createdAt: string;
  updatedAt: string;
  pixPricing: FeeBreakdown;
  cardBasePricing: FeeBreakdown;
  recentOrders: PaymentLinkOrderItem[];
};

export type PublicPaymentLinkData = {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  amountCents: number;
  allowPix: boolean;
  allowCard: boolean;
  allowInstallments: boolean;
  maxInstallments: number;
  passFeesToCustomer: boolean;
  pixFeePercent: number;
  cardFeePercent: number;
  singleUse: boolean;
  status: 'ativo' | 'pausado' | 'pago' | 'cancelado';
  pixPricing: FeeBreakdown;
  cardBasePricing: FeeBreakdown;
  mpConnected: boolean;
  publicKey: string | null;
  prefill: {
    name: string | null;
    cpf: string | null;
    email: string | null;
    phone: string | null;
  } | null;
  paidReceipt: {
    orderId: string;
    method: string;
    installments: number;
    payerFirstName: string;
    totalPaidCents: number;
    paidAt: string | null;
    mpPaymentId: string | null;
  } | null;
};

export function calculateGrossAmountCents(
  baseCents: number,
  feePercent: number,
  passFees: boolean
): FeeBreakdown {
  const safeBase = Math.max(0, Math.round(baseCents));
  const safeRate = Number.isFinite(feePercent) ? Math.max(0, Math.min(49, feePercent)) : 0;
  if (!passFees || safeRate <= 0 || safeBase <= 0) {
    return {
      baseCents: safeBase,
      feeCents: 0,
      totalCents: safeBase,
    };
  }
  const totalCents = Math.round(safeBase / (1 - safeRate / 100));
  return {
    baseCents: safeBase,
    feeCents: Math.max(0, totalCents - safeBase),
    totalCents,
  };
}

export function cleanDigits(raw: string | null | undefined): string {
  return String(raw || '').replace(/\D/g, '');
}

export function formatCpfMask(raw: string | null | undefined): string {
  const digits = cleanDigits(raw).slice(0, 11);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 3)}.${digits.slice(3)}`;
  if (digits.length <= 9) return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6)}`;
  return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9, 11)}`;
}

export function maskCpfPrivacy(raw: string | null | undefined): string {
  const digits = cleanDigits(raw);
  if (digits.length !== 11) return '•••.•••.•••-••';
  return `•••.${digits.slice(3, 6)}.${digits.slice(6, 9)}-••`;
}

export function isValidCpf(raw: string | null | undefined): boolean {
  const digits = cleanDigits(raw);
  if (digits.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;

  let sum1 = 0;
  for (let i = 0; i < 9; i++) {
    sum1 += Number(digits[i]) * (10 - i);
  }
  const mod1 = sum1 % 11;
  const dv1 = mod1 < 2 ? 0 : 11 - mod1;
  if (Number(digits[9]) !== dv1) return false;

  let sum2 = 0;
  for (let i = 0; i < 10; i++) {
    sum2 += Number(digits[i]) * (11 - i);
  }
  const mod2 = sum2 % 11;
  const dv2 = mod2 < 2 ? 0 : 11 - mod2;
  return Number(digits[10]) === dv2;
}

export function formatPhoneInputMask(raw: string | null | undefined): string {
  const d = cleanDigits(raw).slice(0, 11);
  if (d.length <= 2) return d;
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7, 11)}`;
}

export function translateMercadoPagoStatusDetail(detail?: string | null): string {
  const code = (detail || '').trim().toLowerCase();
  switch (code) {
    case 'cc_rejected_bad_filled_card_number':
      return 'Número do cartão incorreto. Verifique os dígitos e tente novamente.';
    case 'cc_rejected_bad_filled_date':
      return 'Data de validade do cartão incorreta (MM/AA).';
    case 'cc_rejected_bad_filled_security_code':
      return 'Código de segurança (CVV) incorreto.';
    case 'cc_rejected_bad_filled_other':
      return 'Verifique os dados do cartão ou do titular (Nome e CPF) e tente novamente.';
    case 'cc_rejected_insufficient_amount':
      return 'Saldo ou limite insuficiente no cartão para este valor.';
    case 'cc_rejected_call_for_authorize':
      return 'O banco emissor pede autorização prévia para esta compra. Libere no app do banco ou tente outro cartão/PIX.';
    case 'cc_rejected_card_disabled':
      return 'Cartão desativado ou bloqueado para compras online. Ative no app do banco ou utilize outro método.';
    case 'cc_rejected_duplicated_payment':
      return 'Pagamento semelhante acabou de ser processado. Aguarde alguns instantes antes de tentar novamente.';
    case 'cc_rejected_high_risk':
      return 'Pagamento não autorizado pela análise antifraude do cartão. Recomendamos tentar via PIX ou outro cartão.';
    case 'cc_rejected_max_attempts':
      return 'Número máximo de tentativas com este cartão atingido. Tente outro cartão ou pague via PIX.';
    case 'cc_rejected_blacklist':
      return 'Não foi possível processar com este cartão. Utilize outro cartão ou PIX.';
    case 'cc_rejected_3ds_mandatory':
      return 'O banco emissor exigiu validação 3DS adicional. Tente outro cartão ou finalize via PIX.';
    case 'cc_rejected_invalid_installments':
      return 'A quantidade de parcelas selecionada não é aceita para este cartão.';
    case 'cc_rejected_card_type_not_allowed':
      return 'Este tipo de cartão não está habilitado para esta compra.';
    case 'cc_rejected_other_reason':
      return 'O banco emissor recusou a transação. Tente outro cartão ou finalize com PIX.';
    default:
      return 'Não foi possível aprovar o pagamento com este cartão. Confira os dados, tente outro cartão ou utilize PIX.';
  }
}
