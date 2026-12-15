'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import {
  AlertCircle,
  Award,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  LoaderCircle,
  Lock,
  Mail,
  Phone,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UserRound,
} from 'lucide-react';
import {
  cleanDigits,
  formatCpfMask,
  formatPhoneInputMask,
  type InstallmentPlanOption,
  isValidCpf,
  type PublicPaymentLinkData,
} from '@/lib/payment-fees';
import { formatCurrency } from '@/lib/utils';

type MpFieldInstance = {
  mount: (containerId: string) => MpFieldInstance;
  unmount: () => void;
  on: (event: string, cb: (data: Record<string, unknown>) => void) => void;
};

type MpSdkInstance = {
  fields: {
    create: (
      fieldType: 'cardNumber' | 'expirationDate' | 'securityCode',
      options?: Record<string, unknown>
    ) => MpFieldInstance;
    createCardToken: (params: {
      cardholderName: string;
      identificationType: string;
      identificationNumber: string;
    }) => Promise<{ id: string; first_six_digits?: string; last_four_digits?: string }>;
  };
  getPaymentMethods?: (params: { bin: string }) => Promise<{
    results?: Array<{ id?: string; name?: string; payment_type_id?: string; secure_thumbnail?: string; thumbnail?: string }>;
  }>;
};

declare global {
  interface Window {
    MercadoPago?: new (publicKey: string, options?: { locale?: string }) => MpSdkInstance;
    MP_DEVICE_SESSION_ID?: string;
  }
}

type PixOrderState = {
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
};

type ConfirmedReceiptState = {
  orderId: string;
  method: string;
  installments: number;
  payerName: string;
  totalPaidCents: number;
  paidAt: string | null;
  mpPaymentId: string | null;
};

function loadScriptOnce(id: string, src: string, attrs?: Record<string, string>): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (src.includes('sdk.mercadopago.com') && window.MercadoPago) {
    return Promise.resolve();
  }
  const existing = document.getElementById(id) as HTMLScriptElement | null;
  if (existing) {
    if (existing.dataset.loaded === '1') return Promise.resolve();
    return new Promise((resolve, reject) => {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Falha ao carregar ${src}`)), { once: true });
    });
  }

  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.id = id;
    script.src = src;
    script.async = true;
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        script.setAttribute(k, v);
      }
    }
    script.onload = () => {
      script.dataset.loaded = '1';
      resolve();
    };
    script.onerror = () => reject(new Error(`Falha ao carregar ${src}`));
    document.head.appendChild(script);
  });
}

function extractSdkTokenError(err: unknown): string {
  if (Array.isArray(err) && err.length > 0) {
    const first = err[0] as { message?: string; code?: string };
    const code = String(first?.code || '').toLowerCase();
    const msg = String(first?.message || '').toLowerCase();
    if (code.includes('cardnumber') || msg.includes('cardnumber') || msg.includes('card number')) {
      return 'Número do cartão incompleto ou inválido.';
    }
    if (code.includes('expiration') || msg.includes('expiration')) {
      return 'Data de validade do cartão inválida (use MM/AA).';
    }
    if (code.includes('security') || msg.includes('security') || msg.includes('cvv')) {
      return 'Código de segurança (CVV) inválido.';
    }
    if (code.includes('cardholder') || msg.includes('cardholder')) {
      return 'Informe o nome impresso no cartão corretamente.';
    }
    if (code.includes('identification') || msg.includes('identification') || msg.includes('doc')) {
      return 'CPF do titular do cartão inválido.';
    }
    if (first?.message) return first.message;
  }
  if (err instanceof Error && err.message) return err.message;
  return 'Confira os dados do cartão (número, validade e CVV) e tente novamente.';
}

export default function CheckoutClientView({
  slug,
  initialLink,
}: {
  slug: string;
  initialLink: PublicPaymentLinkData | null;
}) {
  const [linkData, setLinkData] = useState<PublicPaymentLinkData | null>(initialLink);
  const [method, setMethod] = useState<'pix' | 'card'>(() => {
    if (!initialLink) return 'pix';
    if (initialLink.allowPix) return 'pix';
    if (initialLink.allowCard) return 'card';
    return 'pix';
  });

  // Dados da cliente
  const [payerName, setPayerName] = useState('');
  const [payerCpf, setPayerCpf] = useState('');
  const [payerEmail, setPayerEmail] = useState('');
  const [payerPhone, setPayerPhone] = useState('');

  // Dados do cartão (titular + BIN/parcelas)
  const [cardholderName, setCardholderName] = useState('');
  const [cardholderCpf, setCardholderCpf] = useState('');
  const [touchedHolderName, setTouchedHolderName] = useState(false);
  const [touchedHolderCpf, setTouchedHolderCpf] = useState(false);

  const [selectedInstallments, setSelectedInstallments] = useState(1);
  const [installmentPlans, setInstallmentPlans] = useState<InstallmentPlanOption[]>([]);
  const [detectedBrand, setDetectedBrand] = useState<{
    paymentMethodId: string | null;
    paymentMethodName: string | null;
    issuerId: string | null;
    issuerName: string | null;
    thumbnail: string | null;
    bin: string | null;
  }>({
    paymentMethodId: null,
    paymentMethodName: null,
    issuerId: null,
    issuerName: null,
    thumbnail: null,
    bin: null,
  });
  const [loadingInstallments, setLoadingInstallments] = useState(false);

  // Secure Fields state
  const [mpReady, setMpReady] = useState(false);
  const [mpLoadError, setMpLoadError] = useState<string | null>(null);
  const [focusedField, setFocusedField] = useState<'cardNumber' | 'expirationDate' | 'securityCode' | null>(null);
  const [invalidField, setInvalidField] = useState<Record<string, boolean>>({});
  const mpInstanceRef = useRef<MpSdkInstance | null>(null);
  const currentBinRef = useRef<string>('');

  // Fluxo PIX / Cartão / Confirmação
  const [submitting, setSubmitting] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pixData, setPixData] = useState<PixOrderState | null>(null);
  const [copiedPix, setCopiedPix] = useState(false);
  const [pendingCardOrderId, setPendingCardOrderId] = useState<string | null>(null);
  const [confirmedReceipt, setConfirmedReceipt] = useState<ConfirmedReceiptState | null>(() => {
    if (initialLink?.status === 'pago' && initialLink.paidReceipt) {
      return {
        orderId: initialLink.paidReceipt.orderId,
        method: initialLink.paidReceipt.method,
        installments: initialLink.paidReceipt.installments,
        payerName: initialLink.paidReceipt.payerFirstName,
        totalPaidCents: initialLink.paidReceipt.totalPaidCents,
        paidAt: initialLink.paidReceipt.paidAt,
        mpPaymentId: initialLink.paidReceipt.mpPaymentId,
      };
    }
    return null;
  });

  // Sincronizar Nome/CPF para titular se usuário ainda não editou manualmente
  useEffect(() => {
    if (!touchedHolderName) setCardholderName(payerName);
  }, [payerName, touchedHolderName]);

  useEffect(() => {
    if (!touchedHolderCpf) setCardholderCpf(payerCpf);
  }, [payerCpf, touchedHolderCpf]);

  const cpfDigits = cleanDigits(payerCpf);
  const cpfValid = cpfDigits.length === 11 && isValidCpf(cpfDigits);
  const holderCpfDigits = cleanDigits(cardholderCpf);
  const holderCpfValid = holderCpfDigits.length === 11 && isValidCpf(holderCpfDigits);

  const fetchInstallments = useCallback(
    async (bin?: string | null) => {
      if (!linkData || !linkData.allowCard) return;
      setLoadingInstallments(true);
      try {
        const q = bin ? `?bin=${encodeURIComponent(bin)}` : '';
        const res = await fetch(`/api/public/payment-links/${encodeURIComponent(slug)}/installments${q}`, {
          cache: 'no-store',
        });
        const json = await res.json().catch(() => ({}));
        if (res.ok && Array.isArray(json.plans)) {
          setInstallmentPlans(json.plans);
          setSelectedInstallments((prev) => {
            const exists = json.plans.some((p: InstallmentPlanOption) => p.installments === prev);
            return exists ? prev : 1;
          });
          if (bin && bin.length >= 6) {
            setDetectedBrand({
              paymentMethodId: json.paymentMethodId || null,
              paymentMethodName: json.paymentMethodName || null,
              issuerId: json.issuerId || null,
              issuerName: json.issuerName || null,
              thumbnail: json.thumbnail || null,
              bin,
            });
          }
        }
      } catch {
        // mantém fallback
      } finally {
        setLoadingInstallments(false);
      }
    },
    [linkData, slug]
  );

  // Carrega simulação inicial de parcelas quando o link permite cartão
  useEffect(() => {
    if (linkData && linkData.allowCard && linkData.status === 'ativo' && !confirmedReceipt) {
      void fetchInstallments(null);
    }
  }, [linkData, confirmedReceipt, fetchInstallments]);

  // Carrega script antifraude device_id
  useEffect(() => {
    if (!linkData || linkData.status !== 'ativo' || confirmedReceipt) return;
    loadScriptOnce('mp-security-js', 'https://www.mercadopago.com/v2/security.js', { view: 'checkout' }).catch(() => null);
  }, [linkData, confirmedReceipt]);

  // Inicializa MercadoPago.js SDK v2 e Secure Fields quando Cartão está ativo
  const isCardCheckoutMounted = Boolean(
    linkData &&
      linkData.status === 'ativo' &&
      !confirmedReceipt &&
      !pendingCardOrderId &&
      method === 'card' &&
      linkData.allowCard &&
      linkData.mpConnected &&
      linkData.publicKey
  );

  useEffect(() => {
    if (!isCardCheckoutMounted || !linkData?.publicKey) {
      setMpReady(false);
      return;
    }

    let cancelled = false;
    let cardNumberEl: MpFieldInstance | null = null;
    let expirationEl: MpFieldInstance | null = null;
    let securityEl: MpFieldInstance | null = null;

    async function setupMercadoPagoFields() {
      setMpLoadError(null);
      setMpReady(false);
      try {
        await loadScriptOnce('mp-sdk-v2', 'https://sdk.mercadopago.com/js/v2');
        if (cancelled) return;
        if (!window.MercadoPago) {
          throw new Error('SDK do Mercado Pago indisponível no navegador.');
        }

        const cNumBox = document.getElementById('pl-mp-card-number');
        const cExpBox = document.getElementById('pl-mp-expiration-date');
        const cCvvBox = document.getElementById('pl-mp-security-code');
        if (cNumBox) cNumBox.innerHTML = '';
        if (cExpBox) cExpBox.innerHTML = '';
        if (cCvvBox) cCvvBox.innerHTML = '';

        const mp = new window.MercadoPago(linkData!.publicKey!, { locale: 'pt-BR' });
        mpInstanceRef.current = mp;

        const fieldStyle = {
          fontSize: '15px',
          color: '#0f172a',
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
          fontWeight: '600',
          placeholderColor: '#94a3b8',
          height: '44px',
        };

        cardNumberEl = mp.fields.create('cardNumber', {
          placeholder: '0000 0000 0000 0000',
          style: fieldStyle,
        });
        expirationEl = mp.fields.create('expirationDate', {
          placeholder: 'MM/AA',
          style: fieldStyle,
        });
        securityEl = mp.fields.create('securityCode', {
          placeholder: 'CVV',
          style: fieldStyle,
        });

        cardNumberEl.mount('pl-mp-card-number');
        expirationEl.mount('pl-mp-expiration-date');
        securityEl.mount('pl-mp-security-code');

        cardNumberEl.on('focus', () => setFocusedField('cardNumber'));
        cardNumberEl.on('blur', () => setFocusedField((f) => (f === 'cardNumber' ? null : f)));
        expirationEl.on('focus', () => setFocusedField('expirationDate'));
        expirationEl.on('blur', () => setFocusedField((f) => (f === 'expirationDate' ? null : f)));
        securityEl.on('focus', () => setFocusedField('securityCode'));
        securityEl.on('blur', () => setFocusedField((f) => (f === 'securityCode' ? null : f)));

        cardNumberEl.on('validityChange', (data) => {
          const errs = data?.errorMessages as unknown[] | undefined;
          setInvalidField((prev) => ({ ...prev, cardNumber: Boolean(errs && errs.length > 0) }));
        });
        expirationEl.on('validityChange', (data) => {
          const errs = data?.errorMessages as unknown[] | undefined;
          setInvalidField((prev) => ({ ...prev, expirationDate: Boolean(errs && errs.length > 0) }));
        });
        securityEl.on('validityChange', (data) => {
          const errs = data?.errorMessages as unknown[] | undefined;
          setInvalidField((prev) => ({ ...prev, securityCode: Boolean(errs && errs.length > 0) }));
        });

        cardNumberEl.on('binChange', async (data) => {
          const binVal = typeof data?.bin === 'string' ? data.bin : '';
          if (!binVal || binVal.length < 6) {
            if (currentBinRef.current) {
              currentBinRef.current = '';
              setDetectedBrand({
                paymentMethodId: null,
                paymentMethodName: null,
                issuerId: null,
                issuerName: null,
                thumbnail: null,
                bin: null,
              });
            }
            return;
          }
          const cleanBin = binVal.slice(0, 6);
          if (cleanBin !== currentBinRef.current) {
            currentBinRef.current = cleanBin;
            if (mp.getPaymentMethods) {
              mp.getPaymentMethods({ bin: cleanBin })
                .then((pmRes) => {
                  const list = pmRes?.results || [];
                  const credit = list.find((item) => item.payment_type_id === 'credit_card') || list[0];
                  if (credit && !cancelled) {
                    setDetectedBrand((prev) => ({
                      ...prev,
                      paymentMethodId: credit.id || prev.paymentMethodId,
                      paymentMethodName: credit.name || prev.paymentMethodName,
                      thumbnail: credit.secure_thumbnail || credit.thumbnail || prev.thumbnail,
                      bin: cleanBin,
                    }));
                  }
                })
                .catch(() => null);
            }
            void fetchInstallments(cleanBin);
          }
        });

        if (!cancelled) {
          setMpReady(true);
        }
      } catch (err) {
        if (!cancelled) {
          setMpLoadError(
            err instanceof Error ? err.message : 'Não foi possível carregar o formulário seguro de cartão.'
          );
        }
      }
    }

    void setupMercadoPagoFields();

    return () => {
      cancelled = true;
      mpInstanceRef.current = null;
      try {
        cardNumberEl?.unmount();
      } catch {}
      try {
        expirationEl?.unmount();
      } catch {}
      try {
        securityEl?.unmount();
      } catch {}
    };
  }, [isCardCheckoutMounted, linkData?.publicKey, fetchInstallments]);

  // Polling de pedido pendente (PIX gerado ou Cartão em análise)
  const activePendingOrderId = pixData?.orderId || pendingCardOrderId;
  const checkOrderStatus = useCallback(
    async (orderId: string, silent = true) => {
      if (!silent) setCheckingStatus(true);
      try {
        const res = await fetch(
          `/api/public/payment-links/${encodeURIComponent(slug)}/orders/${encodeURIComponent(orderId)}`,
          { cache: 'no-store' }
        );
        const json = await res.json().catch(() => ({}));
        if (res.ok && json.paid) {
          setConfirmedReceipt({
            orderId: json.orderId,
            method: json.method,
            installments: Number(json.installments ?? 1),
            payerName: payerName.trim() || 'Cliente',
            totalPaidCents: Number(json.totalPaidCents ?? linkData?.amountCents ?? 0),
            paidAt: json.paidAt || new Date().toISOString(),
            mpPaymentId: json.mpPaymentId || null,
          });
          setPixData(null);
          setPendingCardOrderId(null);
          setLinkData((prev) => (prev && prev.singleUse ? { ...prev, status: 'pago' } : prev));
        } else if (res.ok && json.status === 'rejected' && pendingCardOrderId) {
          setPendingCardOrderId(null);
          setErrorMsg('Pagamento recusado na análise do cartão. Confira seus dados ou finalize via PIX.');
        } else if (!silent && !res.ok) {
          setErrorMsg(json.error || 'Não foi possível verificar o status.');
        }
      } catch {
        if (!silent) setErrorMsg('Falha de conexão ao verificar pagamento.');
      } finally {
        if (!silent) setCheckingStatus(false);
      }
    },
    [linkData?.amountCents, payerName, pendingCardOrderId, slug]
  );

  useEffect(() => {
    if (!activePendingOrderId || confirmedReceipt) return;
    const id = setInterval(() => {
      void checkOrderStatus(activePendingOrderId, true);
    }, 3500);
    return () => clearInterval(id);
  }, [activePendingOrderId, confirmedReceipt, checkOrderStatus]);

  const activePlan = useMemo(() => {
    if (!linkData) return null;
    if (method === 'pix') {
      return {
        installments: 1,
        installmentAmountCents: linkData.pixPricing.totalCents,
        totalAmountCents: linkData.pixPricing.totalCents,
        hasInterest: false,
      };
    }
    const found =
      installmentPlans.find((p) => p.installments === selectedInstallments) ||
      installmentPlans[0];
    if (found) return found;
    return {
      installments: 1,
      installmentAmountCents: linkData.cardBasePricing.totalCents,
      totalAmountCents: linkData.cardBasePricing.totalCents,
      hasInterest: false,
    };
  }, [installmentPlans, linkData, method, selectedInstallments]);

  const validatePayerBasic = (): boolean => {
    if (payerName.trim().length < 3) {
      setErrorMsg('Por favor, preencha seu nome completo.');
      return false;
    }
    if (!cpfValid) {
      setErrorMsg('Por favor, informe um CPF válido com 11 dígitos.');
      return false;
    }
    return true;
  };

  const handleGeneratePix = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!validatePayerBasic()) return;

    setSubmitting(true);
    try {
      const res = await fetch(`/api/public/payment-links/${encodeURIComponent(slug)}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'pix',
          name: payerName.trim(),
          cpf: cpfDigits,
          email: payerEmail.trim() || null,
          phone: payerPhone.trim() || null,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.pix) {
        throw new Error(json.error || 'Não foi possível gerar o QR Code PIX.');
      }
      setPixData(json.pix);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao gerar PIX.');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePayCard = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!validatePayerBasic()) return;
    if (!mpInstanceRef.current || !mpReady) {
      setErrorMsg('Aguarde o formulário seguro do cartão terminar de carregar.');
      return;
    }

    const finalHolderName = (cardholderName || payerName).trim();
    const finalHolderCpf = holderCpfValid ? holderCpfDigits : cpfDigits;
    if (finalHolderName.length < 3) {
      setErrorMsg('Informe o nome impresso no cartão.');
      return;
    }
    if (!isValidCpf(finalHolderCpf)) {
      setErrorMsg('Informe um CPF válido do titular do cartão.');
      return;
    }

    setSubmitting(true);
    try {
      const cardToken = await mpInstanceRef.current.fields.createCardToken({
        cardholderName: finalHolderName,
        identificationType: 'CPF',
        identificationNumber: finalHolderCpf,
      });

      if (!cardToken?.id) {
        throw new Error('Não foi possível validar os dados do cartão.');
      }

      const deviceId = typeof window !== 'undefined' ? window.MP_DEVICE_SESSION_ID || null : null;
      const res = await fetch(`/api/public/payment-links/${encodeURIComponent(slug)}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'card',
          name: payerName.trim(),
          cpf: cpfDigits,
          email: payerEmail.trim() || null,
          phone: payerPhone.trim() || null,
          token: cardToken.id,
          paymentMethodId: detectedBrand.paymentMethodId,
          issuerId: detectedBrand.issuerId,
          bin: cardToken.first_six_digits || detectedBrand.bin || currentBinRef.current || null,
          installments: linkData?.allowInstallments ? selectedInstallments : 1,
          deviceId,
        }),
      });

      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.error || 'Não foi possível processar o pagamento com este cartão.');
      }

      if (json.approved) {
        setConfirmedReceipt({
          orderId: json.orderId,
          method: 'card',
          installments: Number(json.installments ?? selectedInstallments ?? 1),
          payerName: payerName.trim(),
          totalPaidCents: Number(json.totalPaidCents ?? activePlan?.totalAmountCents ?? 0),
          paidAt: json.paidAt || new Date().toISOString(),
          mpPaymentId: json.mpPaymentId || null,
        });
        setLinkData((prev) => (prev && prev.singleUse ? { ...prev, status: 'pago' } : prev));
        return;
      }

      if (json.rejected) {
        setErrorMsg(
          json.friendlyMessage ||
            'Pagamento não aprovado pelo emissor do cartão. Confira os dados, tente outro cartão ou utilize PIX.'
        );
        return;
      }

      if (json.pending && json.orderId) {
        setPendingCardOrderId(json.orderId);
        return;
      }

      throw new Error('Resposta inesperada do gateway de pagamento.');
    } catch (err) {
      setErrorMsg(extractSdkTokenError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const copyPixCode = async () => {
    if (!pixData?.qrCode) return;
    try {
      await navigator.clipboard.writeText(pixData.qrCode);
      setCopiedPix(true);
      setTimeout(() => setCopiedPix(false), 2600);
    } catch {
      setErrorMsg('Copie manualmente o código PIX abaixo.');
    }
  };

  // ==================== LINK NÃO ENCONTRADO ====================
  if (!linkData) {
    return (
      <div className="pl-checkout-shell">
        <header className="pl-checkout-topbar">
          <div className="pl-checkout-topbar-inner">
            <Link href="/">
              <Image src="/logo-camila-machado.png" alt="Camila Machado" width={160} height={42} style={{ height: '32px', width: 'auto', objectFit: 'contain' }} />
            </Link>
          </div>
        </header>
        <div className="pl-checkout-container" style={{ display: 'grid', placeItems: 'center' }}>
          <div style={{ background: '#ffffff', border: '1px solid #dce7ef', borderRadius: '22px', padding: '36px 28px', maxWidth: '460px', textAlign: 'center', boxShadow: '0 14px 32px rgba(24, 43, 56, 0.08)' }}>
            <AlertCircle size={40} color="#d97706" style={{ margin: '0 auto 12px' }} />
            <h1 style={{ fontSize: '1.35rem', fontWeight: 800, margin: '0 0 8px' }}>Link de pagamento não encontrado</h1>
            <p style={{ fontSize: '0.88rem', color: '#64748b', margin: '0 0 18px' }}>
              Verifique se o endereço foi digitado corretamente ou solicite um novo link para a clínica.
            </p>
            <Link href="/" className="btn btn-primary">Voltar ao site</Link>
          </div>
        </div>
      </div>
    );
  }

  // ==================== LINK PAUSADO / CANCELADO ====================
  if (linkData.status === 'pausado' || linkData.status === 'cancelado') {
    return (
      <div className="pl-checkout-shell">
        <header className="pl-checkout-topbar">
          <div className="pl-checkout-topbar-inner">
            <Link href="/">
              <Image src="/logo-camila-machado.png" alt="Camila Machado" width={160} height={42} style={{ height: '32px', width: 'auto', objectFit: 'contain' }} />
            </Link>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.76rem', fontWeight: 700, color: '#245d80' }}>
              <ShieldCheck size={15} /> Camila Machado
            </span>
          </div>
        </header>
        <div className="pl-checkout-container" style={{ display: 'grid', placeItems: 'center' }}>
          <div style={{ background: '#ffffff', border: '1px solid #dce7ef', borderRadius: '22px', padding: '36px 28px', maxWidth: '480px', textAlign: 'center', boxShadow: '0 14px 32px rgba(24, 43, 56, 0.08)' }}>
            <AlertCircle size={40} color="#64748b" style={{ margin: '0 auto 12px' }} />
            <h1 style={{ fontSize: '1.3rem', fontWeight: 800, margin: '0 0 8px' }}>Link temporariamente indisponível</h1>
            <p style={{ fontSize: '0.88rem', color: '#64748b', margin: '0 0 18px' }}>
              Este link de cobrança (<strong>{linkData.title}</strong>) foi pausado ou encerrado. Caso precise concluir o pagamento, fale com a clínica.
            </p>
            <a
              href="https://wa.me/5548999287685"
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-primary"
            >
              Falar no WhatsApp da Clínica
            </a>
          </div>
        </div>
      </div>
    );
  }

  // ==================== PAGAMENTO CONFIRMADO ====================
  if (confirmedReceipt) {
    const paidDateFormatted = confirmedReceipt.paidAt
      ? new Intl.DateTimeFormat('pt-BR', {
          timeZone: 'America/Sao_Paulo',
          dateStyle: 'short',
          timeStyle: 'short',
        }).format(new Date(confirmedReceipt.paidAt))
      : 'Agora';

    return (
      <div className="pl-checkout-shell">
        <header className="pl-checkout-topbar">
          <div className="pl-checkout-topbar-inner">
            <Link href="/">
              <Image src="/logo-camila-machado.png" alt="Camila Machado" width={160} height={42} style={{ height: '32px', width: 'auto', objectFit: 'contain' }} />
            </Link>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.76rem', fontWeight: 800, color: '#059669', background: '#ecfdf5', padding: '5px 12px', borderRadius: '999px', border: '1px solid #a7f3d0' }}>
              <CheckCircle2 size={14} /> Pagamento Confirmado
            </span>
          </div>
        </header>

        <div className="pl-checkout-container" style={{ display: 'grid', placeItems: 'center' }}>
          <div style={{ background: '#ffffff', border: '2px solid #86efac', borderRadius: '24px', padding: '32px 26px', maxWidth: '540px', width: '100%', textAlign: 'center', boxShadow: '0 20px 44px rgba(22, 163, 74, 0.14)' }}>
            <div style={{ width: '68px', height: '68px', borderRadius: '50%', background: 'linear-gradient(135deg, #16a34a 0%, #059669 100%)', color: '#ffffff', display: 'grid', placeItems: 'center', margin: '0 auto 14px', boxShadow: '0 10px 24px rgba(22, 163, 74, 0.3)' }}>
              <CheckCircle2 size={36} />
            </div>

            <span style={{ fontSize: '0.74rem', fontWeight: 800, color: '#059669', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
              Confirmação Oficial Mercado Pago
            </span>
            <h1 style={{ fontSize: '1.55rem', fontWeight: 800, color: '#0f172a', margin: '4px 0 8px' }}>
              Pagamento Aprovado!
            </h1>
            <p style={{ fontSize: '0.88rem', color: '#475569', margin: '0 0 20px', lineHeight: 1.5 }}>
              Obrigada, <strong>{confirmedReceipt.payerName}</strong>! Seu pagamento para <strong>{linkData.title}</strong> foi recebido com sucesso e já está registrado no sistema da Camila Machado.
            </p>

            <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '16px', display: 'flex', flexDirection: 'column', gap: '10px', textAlign: 'left', fontSize: '0.84rem', marginBottom: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ color: '#64748b' }}>Serviço / Cobrança:</span>
                <strong style={{ color: '#0f172a', textAlign: 'right' }}>{linkData.title}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ color: '#64748b' }}>Forma de pagamento:</span>
                <strong style={{ color: '#0f172a' }}>
                  {confirmedReceipt.method === 'pix'
                    ? 'PIX Instantâneo'
                    : `Cartão de Crédito (${confirmedReceipt.installments}x)`}
                </strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ color: '#64748b' }}>Total pago:</span>
                <strong style={{ color: '#059669', fontSize: '1rem' }}>
                  {formatCurrency(confirmedReceipt.totalPaidCents)}
                </strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ color: '#64748b' }}>Data da aprovação:</span>
                <strong style={{ color: '#0f172a' }}>{paidDateFormatted}</strong>
              </div>
              {confirmedReceipt.mpPaymentId && (
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                  <span style={{ color: '#64748b' }}>Comprovante MP:</span>
                  <strong style={{ color: '#245d80' }}>#{confirmedReceipt.mpPaymentId}</strong>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
              <Link href="/" style={{ background: '#f1f5f9', color: '#334155', border: '1px solid #cbd5e1', borderRadius: '12px', padding: '11px 18px', fontSize: '0.86rem', fontWeight: 700, textDecoration: 'none' }}>
                Ir para a Home
              </Link>
              <Link href="/cliente" style={{ background: 'linear-gradient(135deg, #245d80 0%, #194866 100%)', color: '#ffffff', borderRadius: '12px', padding: '11px 20px', fontSize: '0.86rem', fontWeight: 800, textDecoration: 'none' }}>
                Acessar Portal do Cliente
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ==================== CHECKOUT TRANSPARENTE ESTILO KIWIFY / CARTPANDA ====================
  return (
    <div className="pl-checkout-shell">
      <header className="pl-checkout-topbar">
        <div className="pl-checkout-topbar-inner">
          <Link href="/" style={{ display: 'inline-flex', alignItems: 'center', gap: '10px' }}>
            <Image
              src="/logo-camila-machado.png"
              alt="Camila Machado - Hipnose Integrativa"
              width={170}
              height={46}
              priority
              style={{ width: 'auto', height: '34px', objectFit: 'contain' }}
            />
          </Link>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: '#ecfdf5', color: '#065f46', border: '1px solid #a7f3d0', borderRadius: '999px', padding: '6px 12px', fontSize: '0.74rem', fontWeight: 800 }}>
            <Lock size={13} /> Checkout 100% Seguro · Mercado Pago
          </div>
        </div>
      </header>

      <main className="pl-checkout-container">
        {!linkData.mpConnected && (
          <div style={{ background: '#fffbeb', border: '1.5px solid #fcd34d', color: '#92400e', borderRadius: '16px', padding: '14px 16px', marginBottom: '18px', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '10px' }}>
            <AlertCircle size={18} style={{ flexShrink: 0 }} />
            <span>O gateway Mercado Pago ainda está sendo conectado pela clínica. Entre em contato pelo WhatsApp se precisar de auxílio.</span>
          </div>
        )}

        <div className="pl-checkout-grid">
          {/* COLUNA PRINCIPAL (DADOS + PAGAMENTO) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '18px', minWidth: 0 }}>
            {/* CARD 1: DADOS DA CLIENTE */}
            <section
              style={{
                background: '#ffffff',
                border: '1px solid #dce7ef',
                borderRadius: '20px',
                padding: '22px',
                boxShadow: '0 10px 28px rgba(24, 43, 56, 0.06)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
                <span
                  style={{
                    width: '28px',
                    height: '28px',
                    borderRadius: '50%',
                    background: '#245d80',
                    color: '#ffffff',
                    fontSize: '0.82rem',
                    fontWeight: 800,
                    display: 'grid',
                    placeItems: 'center',
                    flexShrink: 0,
                  }}
                >
                  1
                </span>
                <div>
                  <h2 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800, color: '#182b38' }}>
                    Seus Dados Pessoais
                  </h2>
                  <span style={{ fontSize: '0.78rem', color: '#64748b' }}>
                    Necessário para emissão do pagamento (PIX ou Cartão) e recibo
                  </span>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <UserRound size={13} color="#245d80" /> Nome completo *
                  </span>
                  <input
                    type="text"
                    required
                    disabled={Boolean(pixData || pendingCardOrderId)}
                    value={payerName}
                    onChange={(e) => setPayerName(e.target.value)}
                    placeholder="Seu nome e sobrenome"
                    style={{
                      height: '46px',
                      border: '1.5px solid #cbd5e1',
                      borderRadius: '12px',
                      padding: '0 13px',
                      fontSize: '0.92rem',
                      fontWeight: 600,
                      color: '#0f172a',
                      background: pixData ? '#f8fafc' : '#ffffff',
                    }}
                  />
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', display: 'flex', justifyContent: 'space-between' }}>
                    <span>CPF *</span>
                    {cpfDigits.length === 11 && (
                      <span style={{ color: cpfValid ? '#059669' : '#dc2626', fontWeight: 800, fontSize: '0.72rem' }}>
                        {cpfValid ? '✓ CPF válido' : 'CPF inválido'}
                      </span>
                    )}
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    required
                    disabled={Boolean(pixData || pendingCardOrderId)}
                    value={payerCpf}
                    onChange={(e) => setPayerCpf(formatCpfMask(e.target.value))}
                    placeholder="000.000.000-00"
                    maxLength={14}
                    style={{
                      height: '46px',
                      border: `1.5px solid ${cpfDigits.length === 11 ? (cpfValid ? '#10b981' : '#ef4444') : '#cbd5e1'}`,
                      borderRadius: '12px',
                      padding: '0 13px',
                      fontSize: '0.92rem',
                      fontWeight: 600,
                      color: '#0f172a',
                      background: pixData ? '#f8fafc' : '#ffffff',
                    }}
                  />
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <Mail size={13} color="#245d80" /> E-mail (opcional)
                  </span>
                  <input
                    type="email"
                    disabled={Boolean(pixData || pendingCardOrderId)}
                    value={payerEmail}
                    onChange={(e) => setPayerEmail(e.target.value)}
                    placeholder="seuemail@exemplo.com"
                    style={{
                      height: '46px',
                      border: '1.5px solid #cbd5e1',
                      borderRadius: '12px',
                      padding: '0 13px',
                      fontSize: '0.9rem',
                      color: '#0f172a',
                      background: pixData ? '#f8fafc' : '#ffffff',
                    }}
                  />
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <Phone size={13} color="#245d80" /> WhatsApp (opcional)
                  </span>
                  <input
                    type="tel"
                    disabled={Boolean(pixData || pendingCardOrderId)}
                    value={payerPhone}
                    onChange={(e) => setPayerPhone(formatPhoneInputMask(e.target.value))}
                    placeholder="(00) 00000-0000"
                    maxLength={15}
                    style={{
                      height: '46px',
                      border: '1.5px solid #cbd5e1',
                      borderRadius: '12px',
                      padding: '0 13px',
                      fontSize: '0.9rem',
                      color: '#0f172a',
                      background: pixData ? '#f8fafc' : '#ffffff',
                    }}
                  />
                </label>
              </div>
            </section>

            {/* CARD 2: FORMA DE PAGAMENTO */}
            <section
              style={{
                background: '#ffffff',
                border: '1px solid #dce7ef',
                borderRadius: '20px',
                padding: '22px',
                boxShadow: '0 10px 28px rgba(24, 43, 56, 0.06)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
                <span
                  style={{
                    width: '28px',
                    height: '28px',
                    borderRadius: '50%',
                    background: '#245d80',
                    color: '#ffffff',
                    fontSize: '0.82rem',
                    fontWeight: 800,
                    display: 'grid',
                    placeItems: 'center',
                    flexShrink: 0,
                  }}
                >
                  2
                </span>
                <div>
                  <h2 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800, color: '#182b38' }}>
                    Forma de Pagamento
                  </h2>
                  <span style={{ fontSize: '0.78rem', color: '#64748b' }}>
                    Selecione como deseja finalizar seu pagamento
                  </span>
                </div>
              </div>

              {/* SELETOR PIX / CARTÃO ESTILO KIWIFY/CARTPANDA */}
              {!pixData && !pendingCardOrderId && (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns:
                      linkData.allowPix && linkData.allowCard ? 'repeat(auto-fit, minmax(190px, 1fr))' : '1fr',
                    gap: '10px',
                    marginBottom: '18px',
                  }}
                >
                  {linkData.allowPix && (
                    <button
                      type="button"
                      onClick={() => {
                        setErrorMsg(null);
                        setMethod('pix');
                      }}
                      style={{
                        border: method === 'pix' ? '2px solid #059669' : '1.5px solid #cbd5e1',
                        background: method === 'pix' ? 'linear-gradient(135deg, #ecfdf5 0%, #f0fdf4 100%)' : '#ffffff',
                        borderRadius: '14px',
                        padding: '13px 14px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        textAlign: 'left',
                        boxShadow: method === 'pix' ? '0 4px 14px rgba(5, 150, 105, 0.14)' : 'none',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <div style={{ width: '38px', height: '38px', borderRadius: '10px', background: method === 'pix' ? '#059669' : '#f1f5f9', color: method === 'pix' ? '#ffffff' : '#475569', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
                          <QrCode size={19} />
                        </div>
                        <div>
                          <strong style={{ display: 'block', fontSize: '0.92rem', color: '#0f172a' }}>PIX</strong>
                          <span style={{ fontSize: '0.74rem', color: '#059669', fontWeight: 700 }}>
                            Aprovação imediata
                          </span>
                        </div>
                      </div>
                      <strong style={{ fontSize: '0.88rem', color: '#065f46' }}>
                        {formatCurrency(linkData.pixPricing.totalCents)}
                      </strong>
                    </button>
                  )}

                  {linkData.allowCard && (
                    <button
                      type="button"
                      onClick={() => {
                        setErrorMsg(null);
                        setMethod('card');
                      }}
                      style={{
                        border: method === 'card' ? '2px solid #245d80' : '1.5px solid #cbd5e1',
                        background: method === 'card' ? 'linear-gradient(135deg, #eaf3f8 0%, #f0f9ff 100%)' : '#ffffff',
                        borderRadius: '14px',
                        padding: '13px 14px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        textAlign: 'left',
                        boxShadow: method === 'card' ? '0 4px 14px rgba(36, 93, 128, 0.15)' : 'none',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <div style={{ width: '38px', height: '38px', borderRadius: '10px', background: method === 'card' ? '#245d80' : '#f1f5f9', color: method === 'card' ? '#ffffff' : '#475569', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
                          <CreditCard size={19} />
                        </div>
                        <div>
                          <strong style={{ display: 'block', fontSize: '0.92rem', color: '#0f172a' }}>
                            Cartão de Crédito
                          </strong>
                          <span style={{ fontSize: '0.74rem', color: '#245d80', fontWeight: 700 }}>
                            {linkData.allowInstallments ? `Em até ${linkData.maxInstallments}x` : 'À vista (1x)'}
                          </span>
                        </div>
                      </div>
                      <strong style={{ fontSize: '0.86rem', color: '#1e3a8a' }}>
                        {formatCurrency(linkData.cardBasePricing.totalCents)}
                      </strong>
                    </button>
                  )}
                </div>
              )}

              {errorMsg && (
                <div
                  style={{
                    background: '#fef2f2',
                    border: '1.5px solid #fecaca',
                    color: '#991b1b',
                    borderRadius: '12px',
                    padding: '12px 14px',
                    marginBottom: '16px',
                    fontSize: '0.82rem',
                    fontWeight: 600,
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '8px',
                  }}
                >
                  <AlertCircle size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span style={{ lineHeight: 1.45 }}>{errorMsg}</span>
                </div>
              )}

              {/* ==================== AGUARDANDO ANÁLISE CARTÃO ==================== */}
              {pendingCardOrderId ? (
                <div style={{ background: '#eff6ff', border: '1.5px solid #93c5fd', borderRadius: '16px', padding: '24px 18px', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px' }}>
                  <LoaderCircle size={32} color="#0284c7" className="is-spinning" />
                  <strong style={{ fontSize: '1.05rem', color: '#1e3a8a' }}>
                    Pagamento em processamento pelo banco...
                  </strong>
                  <p style={{ margin: 0, fontSize: '0.84rem', color: '#334155', maxWidth: '400px', lineHeight: 1.5 }}>
                    Estamos aguardando a confirmação automática do Mercado Pago. Assim que aprovar, esta página será atualizada na hora.
                  </p>
                  <button
                    type="button"
                    disabled={checkingStatus}
                    onClick={() => void checkOrderStatus(pendingCardOrderId, false)}
                    style={{ background: '#245d80', color: '#ffffff', border: 'none', borderRadius: '10px', padding: '10px 18px', fontSize: '0.84rem', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                  >
                    <RefreshCw size={15} /> {checkingStatus ? 'Consultando...' : 'Verificar status agora'}
                  </button>
                </div>
              ) : method === 'pix' ? (
                /* ==================== FLUXO PIX ==================== */
                pixData ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    <div
                      style={{
                        background: '#ffffff',
                        border: '2px dashed #4ade80',
                        borderRadius: '18px',
                        padding: '20px',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        textAlign: 'center',
                        gap: '12px',
                      }}
                    >
                      <span style={{ fontSize: '0.78rem', fontWeight: 800, color: '#065f46', background: '#ecfdf5', padding: '4px 12px', borderRadius: '999px', border: '1px solid #a7f3d0' }}>
                        QR Code PIX Emitido para {payerName.trim()}
                      </span>

                      {pixData.qrCodeBase64 && (
                        <div style={{ padding: '10px', background: '#ffffff', borderRadius: '14px', border: '1px solid #e2e8f0', boxShadow: '0 6px 20px rgba(0,0,0,0.06)' }}>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={`data:image/png;base64,${pixData.qrCodeBase64}`}
                            alt="QR Code PIX Mercado Pago"
                            width={200}
                            height={200}
                            style={{ display: 'block', width: '200px', maxWidth: '100%', height: 'auto', borderRadius: '6px' }}
                          />
                        </div>
                      )}

                      <div style={{ width: '100%', textAlign: 'left' }}>
                        <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#475569', display: 'block', marginBottom: '5px' }}>
                          Código PIX Copia e Cola:
                        </span>
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                          <input
                            type="text"
                            readOnly
                            value={pixData.qrCode}
                            onClick={(e) => (e.target as HTMLInputElement).select()}
                            style={{ flex: '1 1 200px', border: '1px solid #cbd5e1', borderRadius: '10px', padding: '10px 12px', fontSize: '0.78rem', color: '#334155', background: '#f8fafc', fontFamily: 'monospace' }}
                          />
                          <button
                            type="button"
                            onClick={() => void copyPixCode()}
                            style={{
                              background: copiedPix ? '#059669' : '#16a34a',
                              color: '#ffffff',
                              border: 'none',
                              borderRadius: '10px',
                              padding: '10px 16px',
                              fontSize: '0.84rem',
                              fontWeight: 800,
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '6px',
                            }}
                          >
                            {copiedPix ? <Check size={15} /> : <Copy size={15} />}
                            {copiedPix ? 'Copiado!' : 'Copiar PIX'}
                          </button>
                        </div>
                      </div>

                      <div style={{ width: '100%', background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '12px', padding: '12px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.8rem', fontWeight: 700, color: '#065f46' }}>
                          <LoaderCircle size={16} className="is-spinning" />
                          <span>Aguardando pagamento... Atualiza sozinho!</span>
                        </div>
                        <button
                          type="button"
                          disabled={checkingStatus}
                          onClick={() => void checkOrderStatus(pixData.orderId, false)}
                          style={{ background: '#ffffff', color: '#047857', border: '1px solid #6ee7b7', borderRadius: '8px', padding: '6px 12px', fontSize: '0.76rem', fontWeight: 800, cursor: 'pointer' }}
                        >
                          {checkingStatus ? 'Verificando...' : 'Já paguei'}
                        </button>
                      </div>
                    </div>

                    {linkData.allowCard && (
                      <button
                        type="button"
                        onClick={() => {
                          setPixData(null);
                          setMethod('card');
                          setErrorMsg(null);
                        }}
                        style={{ background: 'transparent', border: 'none', color: '#245d80', fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}
                      >
                        Alterar dados ou pagar com Cartão de Crédito
                      </button>
                    )}
                  </div>
                ) : (
                  <form onSubmit={handleGeneratePix} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '14px', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <strong style={{ fontSize: '0.88rem', color: '#065f46', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <QrCode size={16} /> Como funciona o PIX Instantâneo:
                      </strong>
                      <span style={{ fontSize: '0.8rem', color: '#15803d', lineHeight: 1.5 }}>
                        Preencha <strong>seu Nome completo e CPF</strong> no Passo 1 acima e clique no botão abaixo. Você receberá o QR Code oficial e o código Copia e Cola para pagar no app do seu banco com aprovação em segundos.
                      </span>
                    </div>

                    <button
                      type="submit"
                      disabled={submitting || !linkData.mpConnected}
                      style={{
                        width: '100%',
                        background: 'linear-gradient(135deg, #16a34a 0%, #059669 100%)',
                        color: '#ffffff',
                        border: 'none',
                        borderRadius: '14px',
                        padding: '15px 20px',
                        fontSize: '1rem',
                        fontWeight: 800,
                        cursor: submitting ? 'wait' : 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '9px',
                        boxShadow: '0 10px 24px rgba(5, 150, 105, 0.28)',
                      }}
                    >
                      {submitting ? <LoaderCircle size={19} className="is-spinning" /> : <QrCode size={19} />}
                      {submitting
                        ? 'Gerando QR Code PIX...'
                        : `Gerar QR Code PIX · ${formatCurrency(linkData.pixPricing.totalCents)}`}
                    </button>
                  </form>
                )
              ) : (
                /* ==================== FLUXO CARTÃO DE CRÉDITO TRANSPARENTE (KIWIFY STYLE) ==================== */
                !linkData.publicKey ? (
                  <div style={{ background: '#fffbeb', border: '1.5px solid #fcd34d', borderRadius: '14px', padding: '16px', fontSize: '0.84rem', color: '#92400e', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    <span>
                      Os campos de cartão ainda precisam que a clínica finalize a reconexão da chave pública no Mercado Pago. Enquanto isso, você pode finalizar imediatamente via <strong>PIX</strong>!
                    </span>
                    {linkData.allowPix && (
                      <button
                        type="button"
                        onClick={() => setMethod('pix')}
                        style={{ alignSelf: 'flex-start', background: '#16a34a', color: '#ffffff', border: 'none', borderRadius: '10px', padding: '9px 16px', fontSize: '0.82rem', fontWeight: 800, cursor: 'pointer' }}
                      >
                        Pagar com PIX agora
                      </button>
                    )}
                  </div>
                ) : (
                  <form onSubmit={handlePayCard} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    {mpLoadError && (
                      <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', borderRadius: '12px', padding: '12px', fontSize: '0.82rem' }}>
                        {mpLoadError}
                      </div>
                    )}

                    {/* Header cartão com bandeira detectada */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '10px 14px', flexWrap: 'wrap', gap: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.82rem', fontWeight: 700, color: '#182b38' }}>
                        <CreditCard size={17} color="#245d80" />
                        <span>
                          {detectedBrand.paymentMethodName
                            ? `Cartão ${detectedBrand.paymentMethodName}${detectedBrand.issuerName ? ` · ${detectedBrand.issuerName}` : ''}`
                            : 'Dados do Cartão de Crédito'}
                        </span>
                      </div>
                      {detectedBrand.thumbnail ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={detectedBrand.thumbnail}
                          alt={detectedBrand.paymentMethodName || 'Bandeira'}
                          style={{ height: '22px', width: 'auto', objectFit: 'contain' }}
                        />
                      ) : (
                        <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b' }}>
                          Visa · Master · Elo · Amex
                        </span>
                      )}
                    </div>

                    {/* Número do cartão (Secure Field PCI) */}
                    <div>
                      <span style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                        Número do cartão *
                      </span>
                      <div
                        id="pl-mp-card-number"
                        className={`pl-mp-secure-box${focusedField === 'cardNumber' ? ' is-focused' : ''}${invalidField.cardNumber ? ' is-invalid' : ''}`}
                      />
                    </div>

                    {/* Validade & CVV */}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                      <div>
                        <span style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                          Validade (MM/AA) *
                        </span>
                        <div
                          id="pl-mp-expiration-date"
                          className={`pl-mp-secure-box${focusedField === 'expirationDate' ? ' is-focused' : ''}${invalidField.expirationDate ? ' is-invalid' : ''}`}
                        />
                      </div>

                      <div>
                        <span style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                          CVV (código de segurança) *
                        </span>
                        <div
                          id="pl-mp-security-code"
                          className={`pl-mp-secure-box${focusedField === 'securityCode' ? ' is-focused' : ''}${invalidField.securityCode ? ' is-invalid' : ''}`}
                        />
                      </div>
                    </div>

                    {/* Nome impresso no cartão e CPF do titular */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                        <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155' }}>
                          Nome impresso no cartão *
                        </span>
                        <input
                          type="text"
                          required
                          value={cardholderName}
                          onChange={(e) => {
                            setTouchedHolderName(true);
                            setCardholderName(e.target.value);
                          }}
                          placeholder="Como está escrito no cartão"
                          style={{ height: '46px', border: '1.5px solid #cbd5e1', borderRadius: '12px', padding: '0 13px', fontSize: '0.9rem', fontWeight: 600, color: '#0f172a', textTransform: 'uppercase' }}
                        />
                      </label>

                      <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                        <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155' }}>
                          CPF do titular do cartão *
                        </span>
                        <input
                          type="text"
                          inputMode="numeric"
                          required
                          value={cardholderCpf}
                          onChange={(e) => {
                            setTouchedHolderCpf(true);
                            setCardholderCpf(formatCpfMask(e.target.value));
                          }}
                          placeholder="000.000.000-00"
                          maxLength={14}
                          style={{ height: '46px', border: '1.5px solid #cbd5e1', borderRadius: '12px', padding: '0 13px', fontSize: '0.9rem', fontWeight: 600, color: '#0f172a' }}
                        />
                      </label>
                    </div>

                    {/* PARCELAMENTO */}
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                        <span style={{ fontSize: '0.8rem', fontWeight: 800, color: '#182b38' }}>
                          Em quantas vezes deseja pagar? *
                        </span>
                        {loadingInstallments && (
                          <span style={{ fontSize: '0.72rem', color: '#245d80', fontWeight: 700 }}>
                            Calculando parcelas...
                          </span>
                        )}
                      </div>

                      {!linkData.allowInstallments ? (
                        <div style={{ border: '1.5px solid #cbd5e1', background: '#f8fafc', borderRadius: '12px', padding: '12px 14px', fontSize: '0.88rem', fontWeight: 700, color: '#0f172a', display: 'flex', justifyContent: 'space-between' }}>
                          <span>1x de {formatCurrency(linkData.cardBasePricing.totalCents)} (à vista)</span>
                          <span style={{ fontSize: '0.75rem', color: '#64748b' }}>À vista</span>
                        </div>
                      ) : (
                        <select
                          value={selectedInstallments}
                          onChange={(e) => setSelectedInstallments(Number(e.target.value))}
                          style={{
                            width: '100%',
                            height: '48px',
                            border: '2px solid #245d80',
                            borderRadius: '12px',
                            padding: '0 12px',
                            fontSize: '0.92rem',
                            fontWeight: 700,
                            color: '#0f172a',
                            background: '#f8fbfe',
                            cursor: 'pointer',
                          }}
                        >
                          {(installmentPlans.length > 0
                            ? installmentPlans
                            : [
                                {
                                  installments: 1,
                                  installmentRate: 0,
                                  installmentAmountCents: linkData.cardBasePricing.totalCents,
                                  totalAmountCents: linkData.cardBasePricing.totalCents,
                                  hasInterest: false,
                                  recommendedMessage: `1x de ${formatCurrency(linkData.cardBasePricing.totalCents)} (à vista)`,
                                },
                              ]
                          ).map((plan) => (
                            <option key={plan.installments} value={plan.installments}>
                              {plan.recommendedMessage}
                              {plan.installments > 1 ? ` — Total ${formatCurrency(plan.totalAmountCents)}` : ''}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>

                    <button
                      type="submit"
                      disabled={submitting || !mpReady || !linkData.mpConnected}
                      style={{
                        width: '100%',
                        marginTop: '4px',
                        background: 'linear-gradient(135deg, #245d80 0%, #194866 100%)',
                        color: '#ffffff',
                        border: 'none',
                        borderRadius: '14px',
                        padding: '15px 20px',
                        fontSize: '1rem',
                        fontWeight: 800,
                        cursor: submitting || !mpReady ? 'wait' : 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '9px',
                        boxShadow: '0 12px 26px rgba(36, 93, 128, 0.28)',
                      }}
                    >
                      {submitting ? <LoaderCircle size={19} className="is-spinning" /> : <Lock size={18} />}
                      {submitting
                        ? 'Processando pagamento...'
                        : !mpReady
                        ? 'Carregando ambiente seguro...'
                        : activePlan && activePlan.installments > 1
                        ? `Pagar ${activePlan.installments}x de ${formatCurrency(activePlan.installmentAmountCents)}`
                        : `Finalizar Pagamento · ${formatCurrency(activePlan?.totalAmountCents ?? linkData.cardBasePricing.totalCents)}`}
                    </button>

                    <span style={{ textAlign: 'center', fontSize: '0.73rem', color: '#64748b' }}>
                      Os dados do seu cartão são criptografados direto pelo Mercado Pago e nunca ficam salvos em nosso servidor.
                    </span>
                  </form>
                )
              )}
            </section>
          </div>

          {/* COLUNA DIREITA (RESUMO DA COMPRA NO TEMA DA CAMILA) */}
          <aside className="pl-summary-sticky">
            <div
              style={{
                background: '#ffffff',
                border: '1.5px solid #dce7ef',
                borderRadius: '22px',
                overflow: 'hidden',
                boxShadow: '0 14px 36px rgba(24, 43, 56, 0.08)',
              }}
            >
              {/* Faixa superior da Camila */}
              <div
                style={{
                  background: 'linear-gradient(135deg, #1b435c 0%, #245d80 100%)',
                  padding: '18px 20px',
                  color: '#ffffff',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                }}
              >
                <div
                  style={{
                    width: '48px',
                    height: '48px',
                    borderRadius: '50%',
                    overflow: 'hidden',
                    border: '2px solid #d4a843',
                    flexShrink: 0,
                    background: '#194866',
                  }}
                >
                  <Image
                    src="/camila-home.jpeg"
                    alt="Camila Machado"
                    width={48}
                    height={48}
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <strong style={{ display: 'block', fontSize: '0.96rem', color: '#ffffff' }}>
                    Camila Machado
                  </strong>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.72rem', color: '#f5e6c8', fontWeight: 700 }}>
                    <Award size={12} /> Terapia Integrativa · CRT-SBHP/SC 805
                  </span>
                </div>
              </div>

              <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div>
                  <span style={{ fontSize: '0.7rem', fontWeight: 800, color: '#b8860b', textTransform: 'uppercase', letterSpacing: '0.07em' }}>
                    Resumo do Pagamento
                  </span>
                  <h3 style={{ margin: '4px 0 0', fontSize: '1.12rem', fontWeight: 800, color: '#182b38', lineHeight: 1.3 }}>
                    {linkData.title}
                  </h3>
                  {linkData.description && (
                    <p style={{ margin: '6px 0 0', fontSize: '0.8rem', color: '#64748b', lineHeight: 1.5 }}>
                      {linkData.description}
                    </p>
                  )}
                </div>

                <div style={{ borderTop: '1px dashed #cbd5e1', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '0.84rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#475569' }}>
                    <span>Valor do atendimento:</span>
                    <strong style={{ color: '#0f172a' }}>{formatCurrency(linkData.amountCents)}</strong>
                  </div>

                  {(() => {
                    const feeDiff = Math.max(
                      0,
                      (activePlan?.totalAmountCents ?? linkData.amountCents) - linkData.amountCents
                    );
                    if (feeDiff <= 0) return null;
                    return (
                      <div style={{ display: 'flex', justifyContent: 'space-between', color: '#64748b', fontSize: '0.8rem' }}>
                        <span>
                          {method === 'pix'
                            ? 'Taxa de processamento PIX:'
                            : activePlan && activePlan.installments > 1
                            ? `Taxas + parcelamento (${activePlan.installments}x):`
                            : 'Taxa de processamento cartão:'}
                        </span>
                        <span>+ {formatCurrency(feeDiff)}</span>
                      </div>
                    );
                  })()}

                  <div
                    style={{
                      background: '#f8fafc',
                      border: '1.5px solid #e2e8f0',
                      borderRadius: '14px',
                      padding: '12px 14px',
                      marginTop: '4px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '10px',
                    }}
                  >
                    <span style={{ fontWeight: 800, color: '#182b38', fontSize: '0.88rem' }}>
                      Total a pagar:
                    </span>
                    <div style={{ textAlign: 'right' }}>
                      {method === 'card' && activePlan && activePlan.installments > 1 ? (
                        <>
                          <strong style={{ display: 'block', fontSize: '1.18rem', fontWeight: 900, color: '#245d80' }}>
                            {activePlan.installments}x de {formatCurrency(activePlan.installmentAmountCents)}
                          </strong>
                          <span style={{ fontSize: '0.73rem', color: '#64748b' }}>
                            Total: {formatCurrency(activePlan.totalAmountCents)}
                          </span>
                        </>
                      ) : (
                        <strong style={{ display: 'block', fontSize: '1.28rem', fontWeight: 900, color: method === 'pix' ? '#059669' : '#245d80' }}>
                          {formatCurrency(activePlan?.totalAmountCents ?? linkData.amountCents)}
                        </strong>
                      )}
                    </div>
                  </div>
                </div>

                {/* Selos de garantia/segurança */}
                <div style={{ borderTop: '1px solid #f1f5f9', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '7px', fontSize: '0.75rem', color: '#475569' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                    <ShieldCheck size={15} color="#059669" />
                    <span>Processamento oficial via <strong>Mercado Pago</strong></span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                    <Sparkles size={15} color="#b8860b" />
                    <span>Confirmação e registro financeiro automáticos</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                    <Lock size={15} color="#245d80" />
                    <span>Conexão criptografada de ponta a ponta</span>
                  </div>
                </div>
              </div>
            </div>
          </aside>
        </div>
      </main>
    </div>
  );
}
