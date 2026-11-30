'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  LoaderCircle,
  QrCode,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { formatCurrency } from '@/lib/utils';

type PixPayloadState = {
  orderId: string;
  mpPaymentId: string;
  status: string;
  amountCents: number;
  qrCode: string;
  qrCodeBase64: string | null;
  ticketUrl: string | null;
  expiresAt: string | null;
};

export type MercadoPagoConfirmedInfo = {
  paymentMethod: string;
  paidAt: string | null;
  paidAmountCents: number;
};

export function MercadoPagoCheckoutBox({
  paymentId,
  amountCents,
  apiEndpoint,
  checkoutToken,
  initialMode = 'pix',
  autoStartPix = true,
  onBeforeCardRedirect,
  onPaymentConfirmed,
}: {
  paymentId: string;
  amountCents: number;
  apiEndpoint: string;
  checkoutToken?: string | null;
  initialMode?: 'pix' | 'card';
  autoStartPix?: boolean;
  onBeforeCardRedirect?: () => void;
  onPaymentConfirmed: (info: MercadoPagoConfirmedInfo) => void;
}) {
  const [mode, setMode] = useState<'pix' | 'card'>(initialMode);
  const [pixData, setPixData] = useState<PixPayloadState | null>(null);
  const [loadingPix, setLoadingPix] = useState(false);
  const [loadingCard, setLoadingCard] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [confirmedInfo, setConfirmedInfo] = useState<MercadoPagoConfirmedInfo | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const confirmedCalledRef = useRef(false);
  const onConfirmedRef = useRef(onPaymentConfirmed);
  onConfirmedRef.current = onPaymentConfirmed;

  const markConfirmed = useCallback((info: MercadoPagoConfirmedInfo) => {
    setConfirmedInfo(info);
    if (!confirmedCalledRef.current) {
      confirmedCalledRef.current = true;
      onConfirmedRef.current(info);
    }
  }, []);

  const checkStatus = useCallback(
    async (silent = true) => {
      if (confirmedCalledRef.current) return;
      if (!silent) setCheckingStatus(true);
      try {
        const url = new URL(apiEndpoint, window.location.origin);
        if (checkoutToken) url.searchParams.set('token', checkoutToken);
        const res = await fetch(url.toString(), { cache: 'no-store' });
        const json = await res.json().catch(() => ({}));
        if (res.ok && json.paid) {
          markConfirmed({
            paymentMethod: json.paymentMethod || 'pix',
            paidAt: json.paidAt || new Date().toISOString(),
            paidAmountCents: Number(json.paidAmountCents || amountCents),
          });
        } else if (!silent && !res.ok) {
          setErrorMsg(json.error || 'Não foi possível verificar o status agora.');
        }
      } catch {
        if (!silent) setErrorMsg('Falha de rede ao consultar pagamento.');
      } finally {
        if (!silent) setCheckingStatus(false);
      }
    },
    [amountCents, apiEndpoint, checkoutToken, markConfirmed]
  );

  const generatePix = useCallback(async () => {
    if (confirmedCalledRef.current) return;
    setLoadingPix(true);
    setErrorMsg(null);
    try {
      const res = await fetch(apiEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'pix',
          ...(checkoutToken ? { token: checkoutToken } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.pix) {
        throw new Error(json.error || 'Não foi possível gerar o PIX do Mercado Pago.');
      }
      setPixData(json.pix);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao gerar PIX no Mercado Pago.');
    } finally {
      setLoadingPix(false);
    }
  }, [apiEndpoint, checkoutToken]);

  const startCardCheckout = async () => {
    setLoadingCard(true);
    setErrorMsg(null);
    try {
      onBeforeCardRedirect?.();
      const res = await fetch(apiEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'card',
          ...(checkoutToken ? { token: checkoutToken } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.checkout?.initPoint) {
        throw new Error(json.error || 'Não foi possível iniciar o pagamento por cartão.');
      }
      window.location.href = json.checkout.initPoint;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao abrir checkout do Mercado Pago.');
      setLoadingCard(false);
    }
  };

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (mode === 'pix' && autoStartPix && !pixData && !confirmedInfo) {
      void generatePix();
    }
  }, [mode, autoStartPix, pixData, confirmedInfo, generatePix]);

  useEffect(() => {
    if (!pixData || confirmedInfo || mode !== 'pix') return;
    const intervalId = setInterval(() => {
      void checkStatus(true);
    }, 4000);
    return () => clearInterval(intervalId);
  }, [pixData, confirmedInfo, mode, checkStatus]);

  if (confirmedInfo) {
    return (
      <div
        style={{
          background: 'linear-gradient(135deg, #f0fdf4 0%, #dcfce7 100%)',
          border: '1.5px solid #4ade80',
          borderRadius: '18px',
          padding: '20px 18px',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '10px',
        }}
      >
        <div
          style={{
            width: '50px',
            height: '50px',
            borderRadius: '50%',
            background: '#16a34a',
            color: '#ffffff',
            display: 'grid',
            placeItems: 'center',
            boxShadow: '0 6px 18px rgba(22, 163, 74, 0.3)',
          }}
        >
          <CheckCircle2 size={28} />
        </div>
        <strong style={{ fontSize: '1.02rem', fontWeight: 800, color: '#166534' }}>
          Pagamento Confirmado Automaticamente!
        </strong>
        <p style={{ margin: 0, fontSize: '0.82rem', color: '#15803d', lineHeight: 1.45 }}>
          Recebemos <strong>{formatCurrency(amountCents)}</strong> via Mercado Pago. Seu agendamento e recibo já foram atualizados no sistema.
        </p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', width: '100%' }}>
      {/* Alternar PIX / Cartão */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: '6px',
          background: '#f1f5f9',
          padding: '4px',
          borderRadius: '12px',
          border: '1px solid #e2e8f0',
        }}
      >
        <button
          type="button"
          onClick={() => {
            setErrorMsg(null);
            setMode('pix');
          }}
          style={{
            border: 'none',
            borderRadius: '9px',
            padding: '9px 10px',
            fontSize: '0.8rem',
            fontWeight: 800,
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '6px',
            background: mode === 'pix' ? '#059669' : 'transparent',
            color: mode === 'pix' ? '#ffffff' : '#475569',
            boxShadow: mode === 'pix' ? '0 2px 6px rgba(5, 150, 105, 0.25)' : 'none',
            transition: 'all 0.15s ease',
          }}
        >
          <QrCode size={15} /> PIX Instantâneo
        </button>

        <button
          type="button"
          onClick={() => {
            setErrorMsg(null);
            setMode('card');
          }}
          style={{
            border: 'none',
            borderRadius: '9px',
            padding: '9px 10px',
            fontSize: '0.8rem',
            fontWeight: 800,
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '6px',
            background: mode === 'card' ? '#009ee3' : 'transparent',
            color: mode === 'card' ? '#ffffff' : '#475569',
            boxShadow: mode === 'card' ? '0 2px 6px rgba(0, 158, 227, 0.25)' : 'none',
            transition: 'all 0.15s ease',
          }}
        >
          <CreditCard size={15} /> Cartão MP
        </button>
      </div>

      {errorMsg && (
        <div
          style={{
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            borderRadius: '12px',
            padding: '10px 12px',
            fontSize: '0.78rem',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'flex-start',
            gap: '8px',
          }}
        >
          <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '1px' }} />
          <span style={{ lineHeight: 1.4 }}>{errorMsg}</span>
        </div>
      )}

      {mode === 'pix' ? (
        loadingPix ? (
          <div
            style={{
              padding: '28px 16px',
              textAlign: 'center',
              background: '#f8fafc',
              borderRadius: '16px',
              border: '1px solid #e2e8f0',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '10px',
              color: '#475569',
              fontSize: '0.84rem',
              fontWeight: 600,
            }}
          >
            <LoaderCircle size={26} className="is-spinning" color="#059669" />
            <span>Gerando QR Code PIX oficial do Mercado Pago...</span>
          </div>
        ) : pixData ? (
          <>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                padding: '14px',
                background: '#ffffff',
                border: '2px dashed #86efac',
                borderRadius: '16px',
                textAlign: 'center',
                gap: '8px',
              }}
            >
              {pixData.qrCodeBase64 && (
                <div
                  style={{
                    padding: '8px',
                    background: '#ffffff',
                    borderRadius: '12px',
                    border: '1px solid #e2e8f0',
                    boxShadow: '0 4px 14px rgba(0, 0, 0, 0.06)',
                  }}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`data:image/png;base64,${pixData.qrCodeBase64}`}
                    alt="QR Code PIX Mercado Pago"
                    width={180}
                    height={180}
                    style={{ display: 'block', width: '180px', maxWidth: '100%', height: 'auto', borderRadius: '6px' }}
                  />
                </div>
              )}

              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '4px 10px',
                  borderRadius: '999px',
                  background: '#eff6ff',
                  color: '#1d4ed8',
                  border: '1px solid #bfdbfe',
                  fontSize: '0.72rem',
                  fontWeight: 700,
                }}
              >
                <LoaderCircle size={12} className="is-spinning" />
                Aguardando pagamento automático (atualiza sozinho)...
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.72rem', fontWeight: 800, color: '#475569', textTransform: 'uppercase' }}>
                  PIX Copia e Cola (Mercado Pago)
                </span>
                {copiedCode && (
                  <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#16a34a', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                    <Check size={12} /> Copiado!
                  </span>
                )}
              </div>

              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #cbd5e1',
                  borderRadius: '10px',
                  padding: '8px 10px',
                  fontSize: '0.68rem',
                  fontFamily: 'monospace',
                  color: '#334155',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  userSelect: 'all',
                }}
              >
                {pixData.qrCode}
              </div>

              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(pixData.qrCode);
                    setCopiedCode(true);
                    setTimeout(() => setCopiedCode(false), 3000);
                  } catch {
                    // ignore
                  }
                }}
                style={{
                  width: '100%',
                  minHeight: '42px',
                  padding: '10px 14px',
                  borderRadius: '11px',
                  background: copiedCode ? '#15803d' : '#0f766e',
                  color: '#ffffff',
                  border: 'none',
                  fontSize: '0.82rem',
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '7px',
                }}
              >
                {copiedCode ? <Check size={15} /> : <Copy size={15} />}
                {copiedCode ? 'Código PIX Copiado!' : 'Copiar Código PIX (Copia e Cola)'}
              </button>

              <button
                type="button"
                disabled={checkingStatus}
                onClick={() => void checkStatus(false)}
                style={{
                  width: '100%',
                  minHeight: '40px',
                  padding: '9px 14px',
                  borderRadius: '11px',
                  background: '#ffffff',
                  color: '#1e293b',
                  border: '1px solid #cbd5e1',
                  fontSize: '0.78rem',
                  fontWeight: 700,
                  cursor: checkingStatus ? 'wait' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                }}
              >
                <RefreshCw size={14} className={checkingStatus ? 'is-spinning' : ''} />
                {checkingStatus ? 'Verificando no Mercado Pago...' : 'Já fiz o pagamento — Verificar agora'}
              </button>
            </div>
          </>
        ) : (
          <button
            type="button"
            onClick={() => void generatePix()}
            style={{
              width: '100%',
              minHeight: '44px',
              padding: '11px 16px',
              borderRadius: '12px',
              background: '#059669',
              color: '#ffffff',
              border: 'none',
              fontSize: '0.86rem',
              fontWeight: 800,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
            }}
          >
            <QrCode size={17} /> Gerar QR Code PIX ({formatCurrency(amountCents)})
          </button>
        )
      ) : (
        <div
          style={{
            background: 'linear-gradient(135deg, #f0f9ff 0%, #e0f2fe 100%)',
            border: '1.5px solid #7dd3fc',
            borderRadius: '16px',
            padding: '16px',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#0369a1', fontWeight: 800, fontSize: '0.88rem' }}>
            <CreditCard size={18} />
            <span>Cartão de Crédito ou Débito via Mercado Pago</span>
          </div>
          <p style={{ margin: 0, fontSize: '0.78rem', color: '#0c4a6e', lineHeight: 1.45 }}>
            Você será redirecionado(a) com segurança ao ambiente oficial do <strong>Mercado Pago</strong> para concluir o pagamento de{' '}
            <strong>{formatCurrency(amountCents)}</strong>. Ao aprovar, a baixa no sistema é automática.
          </p>

          <button
            type="button"
            disabled={loadingCard}
            onClick={() => void startCardCheckout()}
            style={{
              width: '100%',
              minHeight: '46px',
              padding: '12px 16px',
              borderRadius: '12px',
              background: 'linear-gradient(135deg, #009ee3 0%, #007eb5 100%)',
              color: '#ffffff',
              border: 'none',
              fontSize: '0.88rem',
              fontWeight: 800,
              cursor: loadingCard ? 'wait' : 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              boxShadow: '0 6px 18px rgba(0, 158, 227, 0.28)',
            }}
          >
            {loadingCard ? <LoaderCircle size={17} className="is-spinning" /> : <CreditCard size={17} />}
            <span>{loadingCard ? 'Abrindo Mercado Pago...' : `Pagar ${formatCurrency(amountCents)} com Cartão`}</span>
            {!loadingCard && <ExternalLink size={14} />}
          </button>

          <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '5px', fontSize: '0.71rem', color: '#0369a1' }}>
            <ShieldCheck size={13} /> Ambiente criptografado Mercado Pago • Confirmação imediata
          </span>
        </div>
      )}

      <input type="hidden" value={paymentId} readOnly />
    </div>
  );
}
