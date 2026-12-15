'use client';

import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  Layers,
  Link2,
  LoaderCircle,
  PauseCircle,
  Percent,
  PlayCircle,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Settings2,
  Share2,
  Sparkles,
  Trash2,
  UserRound,
  X,
} from 'lucide-react';
import {
  calculateGrossAmountCents,
  DEFAULT_MERCADOPAGO_FEES,
  maskCpfPrivacy,
  type MercadoPagoFeeSettings,
  type PaymentLinkItem,
} from '@/lib/payment-fees';
import { formatCurrency } from '@/lib/utils';
import { useConfirmDialog } from '@/components/confirm-dialog';
import { WhatsappIcon } from '@/components/whatsapp-icon';

type SimpleClient = {
  id: string;
  name: string;
  phone: string;
  email: string | null;
};

type FilterTab = 'todos' | 'ativo' | 'pago' | 'pausado';

function formatMoneyWhileTyping(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  const cents = parseInt(digits, 10);
  return (cents / 100).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function parseMoneyInputToCents(formatted: string): number {
  const clean = formatted.replace(/\./g, '').replace(',', '.').replace(/[^\d.]/g, '');
  const val = parseFloat(clean);
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.round(val * 100);
}

function formatDateTimePt(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

export default function AdminLinksPagamentoPage() {
  const { confirmDialog, dialogNode } = useConfirmDialog();

  const [links, setLinks] = useState<PaymentLinkItem[]>([]);
  const [feeSettings, setFeeSettings] = useState<MercadoPagoFeeSettings>(DEFAULT_MERCADOPAGO_FEES);
  const [mpConnected, setMpConnected] = useState(false);
  const [hasPublicKey, setHasPublicKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [origin, setOrigin] = useState('https://camilaintegrativa.vercel.app');

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<FilterTab>('todos');
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [expandedLinkId, setExpandedLinkId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Clientes para vínculo opcional
  const [clients, setClients] = useState<SimpleClient[]>([]);
  const [clientSearch, setClientSearch] = useState('');
  const [clientPickerOpen, setClientPickerOpen] = useState(false);

  // Modal Criar Novo Link
  const [createOpen, setCreateOpen] = useState(false);
  const [submittingCreate, setSubmittingCreate] = useState(false);
  const [formTitle, setFormTitle] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formAmountStr, setFormAmountStr] = useState('');
  const [formClientId, setFormClientId] = useState<string | null>(null);
  const [formAllowPix, setFormAllowPix] = useState(true);
  const [formAllowCard, setFormAllowCard] = useState(true);
  const [formAllowInstallments, setFormAllowInstallments] = useState(true);
  const [formMaxInstallments, setFormMaxInstallments] = useState(12);
  const [formPassFees, setFormPassFees] = useState(true);
  const [formSingleUse, setFormSingleUse] = useState(true);
  const [formError, setFormError] = useState('');

  // Modal Link Recém-Criado
  const [readyLink, setReadyLink] = useState<PaymentLinkItem | null>(null);

  // Modal Configurar Taxas MP
  const [feesModalOpen, setFeesModalOpen] = useState(false);
  const [savingFees, setSavingFees] = useState(false);
  const [editPixFee, setEditPixFee] = useState('0.99');
  const [editCardFee, setEditCardFee] = useState('4.98');
  const [editPassDefault, setEditPassDefault] = useState(true);

  const showToast = useCallback((type: 'success' | 'error', message: string) => {
    setToast({ type, message });
    setTimeout(() => {
      setToast((prev) => (prev?.message === message ? null : prev));
    }, 5000);
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined' && window.location.origin) {
      setOrigin(window.location.origin);
    }
  }, []);

  const loadLinks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/payment-links', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Erro ao carregar links.');
      setLinks(data.links || []);
      if (data.feeSettings) {
        setFeeSettings(data.feeSettings);
        setEditPixFee(String(data.feeSettings.pixFeePercent ?? 0.99));
        setEditCardFee(String(data.feeSettings.cardFeePercent ?? 4.98));
        setEditPassDefault(Boolean(data.feeSettings.passFeesDefault ?? true));
      }
      setMpConnected(Boolean(data.mpConnected));
      setHasPublicKey(Boolean(data.hasPublicKey));
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao carregar links.');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  const loadClients = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/clients?limit=0', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.clients)) {
        setClients(data.clients);
      }
    } catch {
      // non-blocking
    }
  }, []);

  useEffect(() => {
    void loadLinks();
    void loadClients();
  }, [loadLinks, loadClients]);

  const openCreateModal = () => {
    setFormTitle('');
    setFormDescription('');
    setFormAmountStr('');
    setFormClientId(null);
    setClientSearch('');
    setClientPickerOpen(false);
    setFormAllowPix(true);
    setFormAllowCard(true);
    setFormAllowInstallments(true);
    setFormMaxInstallments(12);
    setFormPassFees(feeSettings.passFeesDefault);
    setFormSingleUse(true);
    setFormError('');
    setCreateOpen(true);
  };

  const getCheckoutUrl = (slug: string) => `${origin.replace(/\/+$/, '')}/pagar/${slug}`;

  const copyCheckoutUrl = async (slug: string) => {
    const url = getCheckoutUrl(slug);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedSlug(slug);
      showToast('success', 'Link de pagamento copiado!');
      setTimeout(() => setCopiedSlug((cur) => (cur === slug ? null : cur)), 2500);
    } catch {
      showToast('error', 'Não foi possível copiar automaticamente. Copie o endereço exibido.');
    }
  };

  const openWhatsappShare = (item: PaymentLinkItem) => {
    const url = getCheckoutUrl(item.slug);
    const amountText = formatCurrency(item.amountCents);
    const methods: string[] = [];
    if (item.allowPix) methods.push('PIX');
    if (item.allowCard) {
      methods.push(item.allowInstallments ? `Cartão em até ${item.maxInstallments}x` : 'Cartão à vista');
    }
    const clientObj = item.clientId ? clients.find((c) => c.id === item.clientId) : null;
    const firstName = clientObj ? clientObj.name.split(/\s+/)[0] : '';
    const greeting = firstName ? `Olá, *${firstName}*! 🌿` : 'Olá! 🌿';
    const message = `${greeting}\n\nSegue o seu link seguro de pagamento da *Clínica Camila Machado*:\n\n✨ *${item.title}*\n💰 *Valor:* ${amountText}\n💳 *Opções:* ${methods.join(' ou ')}\n\n👉 *Acesse para pagar:*\n${url}\n\nQualquer dúvida, estou à disposição!`;
    const phoneDigits = clientObj?.phone ? clientObj.phone.replace(/\D/g, '') : '';
    const waPhone = phoneDigits.length >= 10 ? (phoneDigits.startsWith('55') ? phoneDigits : `55${phoneDigits}`) : '';
    const waUrl = waPhone
      ? `https://wa.me/${waPhone}?text=${encodeURIComponent(message)}`
      : `https://wa.me/?text=${encodeURIComponent(message)}`;
    window.open(waUrl, '_blank', 'noopener,noreferrer');
  };

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError('');

    const titleClean = formTitle.trim();
    const amountCents = parseMoneyInputToCents(formAmountStr);
    if (titleClean.length < 2) {
      setFormError('Digite um título para o link de pagamento.');
      return;
    }
    if (amountCents < 100) {
      setFormError('Informe um valor válido de pelo menos R$ 1,00.');
      return;
    }
    if (!formAllowPix && !formAllowCard) {
      setFormError('Ative pelo menos uma forma de pagamento (PIX ou Cartão).');
      return;
    }

    setSubmittingCreate(true);
    try {
      const res = await fetch('/api/admin/payment-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: titleClean,
          description: formDescription.trim() || null,
          amountCents,
          clientId: formClientId,
          allowPix: formAllowPix,
          allowCard: formAllowCard,
          allowInstallments: formAllowCard ? formAllowInstallments : false,
          maxInstallments: formAllowCard && formAllowInstallments ? formMaxInstallments : 1,
          passFeesToCustomer: formPassFees,
          pixFeePercent: feeSettings.pixFeePercent,
          cardFeePercent: feeSettings.cardFeePercent,
          singleUse: formSingleUse,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.link) {
        throw new Error(json.error || 'Não foi possível criar o link.');
      }

      const created: PaymentLinkItem = json.link;
      setLinks((prev) => [created, ...prev]);
      setCreateOpen(false);
      setReadyLink(created);
      showToast('success', 'Link de pagamento gerado com sucesso!');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Erro ao gerar link.');
    } finally {
      setSubmittingCreate(false);
    }
  };

  const handleToggleStatus = async (item: PaymentLinkItem) => {
    const nextStatus = item.status === 'ativo' ? 'pausado' : 'ativo';
    setBusyId(item.id);
    try {
      const res = await fetch(`/api/admin/payment-links/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.link) throw new Error(json.error || 'Erro ao atualizar link.');
      setLinks((prev) => prev.map((l) => (l.id === item.id ? json.link : l)));
      showToast('success', nextStatus === 'pausado' ? 'Link pausado.' : 'Link reativado!');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao atualizar link.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteLink = async (item: PaymentLinkItem) => {
    const { confirmed } = await confirmDialog({
      title: 'Excluir Link de Pagamento',
      description: 'Tem certeza que deseja excluir este link? Quem tentar acessar o endereço não conseguirá mais pagar por ele.',
      highlightText: item.title,
      confirmLabel: 'Sim, Excluir Link',
      cancelLabel: 'Cancelar',
      variant: 'danger',
    });
    if (!confirmed) return;

    setBusyId(item.id);
    try {
      const res = await fetch(`/api/admin/payment-links/${item.id}`, { method: 'DELETE' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Erro ao excluir.');
      setLinks((prev) => prev.filter((l) => l.id !== item.id));
      showToast('success', 'Link de pagamento removido.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao excluir.');
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveFees = async (e: FormEvent) => {
    e.preventDefault();
    setSavingFees(true);
    try {
      const pixNum = Math.max(0, Math.min(25, parseFloat(editPixFee.replace(',', '.')) || 0));
      const cardNum = Math.max(0, Math.min(35, parseFloat(editCardFee.replace(',', '.')) || 0));
      const res = await fetch('/api/admin/payment-links/fees', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pixFeePercent: pixNum,
          cardFeePercent: cardNum,
          passFeesDefault: editPassDefault,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.feeSettings) throw new Error(json.error || 'Erro ao salvar taxas.');
      setFeeSettings(json.feeSettings);
      setFeesModalOpen(false);
      showToast('success', 'Taxas do Mercado Pago salvas!');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Erro ao salvar taxas.');
    } finally {
      setSavingFees(false);
    }
  };

  const previewAmountCents = parseMoneyInputToCents(formAmountStr);
  const previewPix = useMemo(
    () => calculateGrossAmountCents(previewAmountCents, feeSettings.pixFeePercent, formPassFees),
    [previewAmountCents, feeSettings.pixFeePercent, formPassFees]
  );
  const previewCard = useMemo(
    () => calculateGrossAmountCents(previewAmountCents, feeSettings.cardFeePercent, formPassFees),
    [previewAmountCents, feeSettings.cardFeePercent, formPassFees]
  );

  const filteredClients = useMemo(() => {
    const q = clientSearch.trim().toLowerCase();
    if (!q) return clients.slice(0, 30);
    return clients
      .filter((c) => c.name.toLowerCase().includes(q) || (c.phone || '').includes(q))
      .slice(0, 30);
  }, [clients, clientSearch]);

  const selectedClient = useMemo(
    () => (formClientId ? clients.find((c) => c.id === formClientId) || null : null),
    [clients, formClientId]
  );

  const filteredLinks = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return links.filter((l) => {
      if (statusFilter !== 'todos' && l.status !== statusFilter) return false;
      if (!q) return true;
      return (
        l.title.toLowerCase().includes(q) ||
        l.slug.toLowerCase().includes(q) ||
        (l.clientName || '').toLowerCase().includes(q)
      );
    });
  }, [links, statusFilter, searchTerm]);

  const stats = useMemo(() => {
    const ativos = links.filter((l) => l.status === 'ativo').length;
    const totalPaidCount = links.reduce((acc, l) => acc + l.paidCount, 0);
    const totalReceivedCents = links.reduce((acc, l) => acc + l.totalReceivedCents, 0);
    return { ativos, totalPaidCount, totalReceivedCents };
  }, [links]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', maxWidth: '1220px', margin: '0 auto', width: '100%' }}>
      {/* TOAST DE FEEDBACK */}
      {toast && (
        <div
          style={{
            position: 'fixed',
            bottom: '20px',
            right: '20px',
            zIndex: 99999,
            background: toast.type === 'success' ? '#065f46' : '#991b1b',
            color: '#ffffff',
            padding: '12px 18px',
            borderRadius: '14px',
            boxShadow: '0 14px 30px rgba(15, 23, 42, 0.28)',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            fontSize: '0.86rem',
            fontWeight: 700,
            maxWidth: 'calc(100vw - 32px)',
          }}
        >
          {toast.type === 'success' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
          <span>{toast.message}</span>
        </div>
      )}

      {/* CABEÇALHO HERO */}
      <section
        style={{
          background: 'linear-gradient(135deg, #1b435c 0%, #245d80 60%, #1d4e6b 100%)',
          borderRadius: '22px',
          padding: '24px',
          color: '#ffffff',
          boxShadow: '0 14px 32px rgba(24, 43, 56, 0.16)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '16px',
        }}
      >
        <div style={{ flex: '1 1 320px', minWidth: 0 }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: 'rgba(255,255,255,0.14)', borderRadius: '999px', padding: '4px 12px', fontSize: '0.72rem', fontWeight: 800, letterSpacing: '0.04em', textTransform: 'uppercase', marginBottom: '10px' }}>
            <Link2 size={13} /> Checkout Mercado Pago · PIX &amp; Cartão Transparente
          </div>
          <h2 style={{ fontSize: '1.45rem', fontWeight: 800, color: '#ffffff', margin: 0 }}>
            Links de Pagamento Personalizados
          </h2>
          <p style={{ margin: '6px 0 0', fontSize: '0.86rem', color: 'rgba(255,255,255,0.88)', lineHeight: 1.5, maxWidth: '640px' }}>
            Gere links personalizados com o visual da sua clínica para enviar no WhatsApp. A cliente escolhe{' '}
            <strong>PIX</strong> ou <strong>Cartão parcelado</strong> no próprio checkout e o valor cai automático no Financeiro.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            onClick={() => setFeesModalOpen(true)}
            style={{
              background: 'rgba(255, 255, 255, 0.14)',
              color: '#ffffff',
              border: '1px solid rgba(255, 255, 255, 0.28)',
              borderRadius: '12px',
              padding: '11px 16px',
              fontSize: '0.84rem',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
            }}
          >
            <Percent size={16} /> Taxas MP ({feeSettings.pixFeePercent}% / {feeSettings.cardFeePercent}%)
          </button>

          <button
            type="button"
            onClick={openCreateModal}
            style={{
              background: 'linear-gradient(135deg, #d4a843 0%, #b8860b 100%)',
              color: '#ffffff',
              border: 'none',
              borderRadius: '12px',
              padding: '12px 20px',
              fontSize: '0.9rem',
              fontWeight: 800,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              boxShadow: '0 8px 20px rgba(184, 134, 11, 0.35)',
            }}
          >
            <Plus size={18} /> Novo Link de Pagamento
          </button>
        </div>
      </section>

      {/* AVISO STATUS MERCADO PAGO */}
      {!loading && !mpConnected && (
        <div
          style={{
            background: '#fffbeb',
            border: '1.5px solid #fcd34d',
            borderRadius: '16px',
            padding: '16px 18px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', flex: '1 1 280px' }}>
            <AlertCircle size={20} color="#d97706" style={{ flexShrink: 0, marginTop: '2px' }} />
            <div>
              <strong style={{ display: 'block', fontSize: '0.9rem', color: '#92400e' }}>
                Conecte o Mercado Pago antes de receber pelos links
              </strong>
              <span style={{ fontSize: '0.8rem', color: '#78350f', lineHeight: 1.45, display: 'block' }}>
                Você já pode criar links de teste, mas para a cliente pagar com PIX ou Cartão na tela é necessário conectar sua conta Mercado Pago em 1 clique nas Configurações.
              </span>
            </div>
          </div>
          <Link
            href="/admin/configuracoes?section=gateway"
            style={{
              background: '#009ee3',
              color: '#ffffff',
              borderRadius: '10px',
              padding: '10px 16px',
              fontSize: '0.82rem',
              fontWeight: 800,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
              textDecoration: 'none',
            }}
          >
            <Settings2 size={15} /> Conectar Mercado Pago
          </Link>
        </div>
      )}

      {!loading && mpConnected && !hasPublicKey && (
        <div
          style={{
            background: '#eff6ff',
            border: '1.5px solid #93c5fd',
            borderRadius: '16px',
            padding: '14px 18px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: '1 1 260px' }}>
            <AlertCircle size={18} color="#0284c7" style={{ flexShrink: 0 }} />
            <span style={{ fontSize: '0.82rem', color: '#1e3a8a', lineHeight: 1.45 }}>
              <strong>Aviso:</strong> O PIX já está ativo! Para habilitar os campos transparentes de <strong>Cartão na tela</strong>, clique em <em>Reconectar Conta</em> no Gateway Mercado Pago para atualizar a Chave Pública OAuth.
            </span>
          </div>
          <Link
            href="/admin/configuracoes?section=gateway"
            style={{
              background: '#0284c7',
              color: '#ffffff',
              borderRadius: '10px',
              padding: '8px 14px',
              fontSize: '0.78rem',
              fontWeight: 800,
              textDecoration: 'none',
            }}
          >
            Ir para Gateway
          </Link>
        </div>
      )}

      {/* CARDS DE RESUMO */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '16px 18px' }}>
          <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Links Ativos
          </span>
          <strong style={{ display: 'block', fontSize: '1.5rem', fontWeight: 900, color: '#245d80', marginTop: '4px' }}>
            {stats.ativos}
          </strong>
        </div>

        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '16px 18px' }}>
          <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Pagamentos Confirmados
          </span>
          <strong style={{ display: 'block', fontSize: '1.5rem', fontWeight: 900, color: '#059669', marginTop: '4px' }}>
            {stats.totalPaidCount}
          </strong>
        </div>

        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '16px 18px' }}>
          <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Valor Base Recebido
          </span>
          <strong style={{ display: 'block', fontSize: '1.5rem', fontWeight: 900, color: '#0f172a', marginTop: '4px' }}>
            {formatCurrency(stats.totalReceivedCents)}
          </strong>
        </div>

        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '16px 18px' }}>
          <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Repasse de Taxas Padrão
          </span>
          <strong style={{ display: 'block', fontSize: '1rem', fontWeight: 800, color: feeSettings.passFeesDefault ? '#059669' : '#64748b', marginTop: '6px' }}>
            {feeSettings.passFeesDefault ? 'Ativado (Cliente paga taxa)' : 'Desativado (Clínica absorve)'}
          </strong>
        </div>
      </div>

      {/* BARRA DE BUSCA E FILTROS */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '12px 16px' }}>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {(
            [
              { id: 'todos', label: 'Todos' },
              { id: 'ativo', label: 'Ativos' },
              { id: 'pago', label: 'Pagos' },
              { id: 'pausado', label: 'Pausados' },
            ] as const
          ).map((tab) => {
            const active = statusFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                style={{
                  border: active ? '1.5px solid #245d80' : '1px solid #e2e8f0',
                  background: active ? '#eaf3f8' : '#f8fafc',
                  color: active ? '#245d80' : '#475569',
                  borderRadius: '999px',
                  padding: '7px 14px',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', maxWidth: '380px' }}>
          <div style={{ position: 'relative', flex: 1 }}>
            <Search size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar por título ou cliente..."
              style={{
                width: '100%',
                border: '1px solid #cbd5e1',
                borderRadius: '10px',
                padding: '8px 12px 8px 34px',
                fontSize: '0.84rem',
                color: '#0f172a',
              }}
            />
          </div>
          <button
            type="button"
            onClick={() => void loadLinks()}
            title="Atualizar lista"
            style={{
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: '10px',
              padding: '8px 10px',
              cursor: 'pointer',
              color: '#475569',
              display: 'grid',
              placeItems: 'center',
            }}
          >
            <RefreshCw size={16} />
          </button>
        </div>
      </div>

      {/* LISTA DE LINKS */}
      {loading ? (
        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '18px', padding: '48px 20px', textAlign: 'center', color: '#64748b' }}>
          <LoaderCircle size={28} style={{ margin: '0 auto 10px', animation: 'spin 1s linear infinite' }} />
          <p style={{ margin: 0, fontWeight: 600 }}>Carregando links de pagamento...</p>
        </div>
      ) : filteredLinks.length === 0 ? (
        <div style={{ background: '#ffffff', border: '1.5px dashed #cbd5e1', borderRadius: '20px', padding: '48px 24px', textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px' }}>
          <div style={{ width: '56px', height: '56px', borderRadius: '16px', background: '#eaf3f8', color: '#245d80', display: 'grid', placeItems: 'center' }}>
            <Link2 size={28} />
          </div>
          <div>
            <strong style={{ display: 'block', fontSize: '1.05rem', color: '#0f172a' }}>
              {links.length === 0 ? 'Nenhum link de pagamento criado ainda' : 'Nenhum link encontrado neste filtro'}
            </strong>
            <span style={{ fontSize: '0.85rem', color: '#64748b', display: 'block', marginTop: '4px' }}>
              Clique em <strong>Novo Link de Pagamento</strong> para gerar sua primeira cobrança personalizada com PIX e Cartão parcelado.
            </span>
          </div>
          <button
            type="button"
            onClick={openCreateModal}
            style={{
              marginTop: '4px',
              background: '#245d80',
              color: '#ffffff',
              border: 'none',
              borderRadius: '12px',
              padding: '11px 20px',
              fontSize: '0.86rem',
              fontWeight: 800,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
            }}
          >
            <Plus size={16} /> Criar Primeiro Link
          </button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {filteredLinks.map((item) => {
            const url = getCheckoutUrl(item.slug);
            const isPaid = item.status === 'pago';
            const isPaused = item.status === 'pausado';
            const statusStyle = isPaid
              ? { bg: '#dcfce7', color: '#166534', border: '#86efac', label: '✓ Pago' }
              : isPaused
              ? { bg: '#f1f5f9', color: '#475569', border: '#cbd5e1', label: 'Pausado' }
              : { bg: '#e0f2fe', color: '#0369a1', border: '#bae6fd', label: 'Ativo' };
            const isExpanded = expandedLinkId === item.id;
            const approvedOrders = item.recentOrders.filter((o) => o.settled || o.mpStatus === 'approved');

            return (
              <div
                key={item.id}
                style={{
                  background: '#ffffff',
                  border: `1.5px solid ${isPaid ? '#86efac' : '#e2e8f0'}`,
                  borderRadius: '18px',
                  padding: '18px 20px',
                  boxShadow: '0 4px 14px rgba(15, 23, 42, 0.04)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '14px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px' }}>
                  <div style={{ flex: '1 1 320px', minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' }}>
                      <span
                        style={{
                          padding: '3px 10px',
                          borderRadius: '999px',
                          fontSize: '0.72rem',
                          fontWeight: 800,
                          background: statusStyle.bg,
                          color: statusStyle.color,
                          border: `1px solid ${statusStyle.border}`,
                        }}
                      >
                        {statusStyle.label}
                      </span>
                      <span style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 600 }}>
                        {item.singleUse ? 'Uso único' : `Reutilizável (${item.paidCount} pag.)`} · {formatDateTimePt(item.createdAt)}
                      </span>
                      {item.clientName && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.73rem', fontWeight: 700, background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '999px', padding: '2px 9px', color: '#334155' }}>
                          <UserRound size={11} /> {item.clientName}
                        </span>
                      )}
                    </div>

                    <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800, color: '#0f172a' }}>{item.title}</h3>
                    {item.description && (
                      <p style={{ margin: '4px 0 0', fontSize: '0.82rem', color: '#64748b', lineHeight: 1.45 }}>
                        {item.description}
                      </p>
                    )}

                    {/* Chips de formas aceitas & valores */}
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' }}>
                      {item.allowPix && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.75rem', fontWeight: 700, padding: '4px 10px', borderRadius: '8px', background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0' }}>
                          <QrCode size={13} /> PIX: {formatCurrency(item.pixPricing.totalCents)}
                        </span>
                      )}
                      {item.allowCard && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.75rem', fontWeight: 700, padding: '4px 10px', borderRadius: '8px', background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe' }}>
                          <CreditCard size={13} /> Cartão 1x: {formatCurrency(item.cardBasePricing.totalCents)}
                          {item.allowInstallments ? ` (até ${item.maxInstallments}x)` : ' (somente 1x)'}
                        </span>
                      )}
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.75rem', fontWeight: 700, padding: '4px 10px', borderRadius: '8px', background: item.passFeesToCustomer ? '#fefce8' : '#f8fafc', color: item.passFeesToCustomer ? '#a16207' : '#64748b', border: `1px solid ${item.passFeesToCustomer ? '#fde68a' : '#e2e8f0'}` }}>
                        <Percent size={12} /> {item.passFeesToCustomer ? 'Taxas repassadas ao cliente' : 'Clínica absorve taxas'}
                      </span>
                    </div>
                  </div>

                  {/* Valor líquido e ações */}
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '10px' }}>
                    <div style={{ textAlign: 'right' }}>
                      <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#64748b', display: 'block', textTransform: 'uppercase' }}>
                        Valor Base (Líquido)
                      </span>
                      <strong style={{ fontSize: '1.35rem', fontWeight: 900, color: '#245d80' }}>
                        {formatCurrency(item.amountCents)}
                      </strong>
                    </div>

                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        onClick={() => void copyCheckoutUrl(item.slug)}
                        style={{
                          background: copiedSlug === item.slug ? '#059669' : '#245d80',
                          color: '#ffffff',
                          border: 'none',
                          borderRadius: '10px',
                          padding: '8px 13px',
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                        }}
                      >
                        {copiedSlug === item.slug ? <Check size={14} /> : <Copy size={14} />}
                        {copiedSlug === item.slug ? 'Copiado!' : 'Copiar Link'}
                      </button>

                      <button
                        type="button"
                        onClick={() => openWhatsappShare(item)}
                        style={{
                          background: '#16a34a',
                          color: '#ffffff',
                          border: 'none',
                          borderRadius: '10px',
                          padding: '8px 13px',
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                        }}
                      >
                        <WhatsappIcon size={14} color="#ffffff" /> Enviar
                      </button>

                      <a
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          background: '#f8fafc',
                          color: '#334155',
                          border: '1px solid #cbd5e1',
                          borderRadius: '10px',
                          padding: '8px 11px',
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          textDecoration: 'none',
                        }}
                      >
                        <ExternalLink size={14} /> Abrir
                      </a>

                      {item.status !== 'pago' && (
                        <button
                          type="button"
                          disabled={busyId === item.id}
                          onClick={() => void handleToggleStatus(item)}
                          title={isPaused ? 'Reativar link' : 'Pausar link'}
                          style={{
                            background: '#f8fafc',
                            color: '#475569',
                            border: '1px solid #cbd5e1',
                            borderRadius: '10px',
                            padding: '8px 10px',
                            fontSize: '0.78rem',
                            fontWeight: 700,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                          }}
                        >
                          {isPaused ? <PlayCircle size={15} /> : <PauseCircle size={15} />}
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handleDeleteLink(item)}
                        title="Excluir link"
                        style={{
                          background: '#fef2f2',
                          color: '#dc2626',
                          border: '1px solid #fecaca',
                          borderRadius: '10px',
                          padding: '8px 10px',
                          cursor: 'pointer',
                          display: 'grid',
                          placeItems: 'center',
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                </div>

                {/* URL resumida + Pagadora confirmada */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', paddingTop: '10px', borderTop: '1px solid #f1f5f9', fontSize: '0.76rem' }}>
                  <span style={{ color: '#64748b', wordBreak: 'break-all' }}>
                    Link: <strong style={{ color: '#245d80' }}>{url}</strong>
                  </span>

                  {item.recentOrders.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setExpandedLinkId(isExpanded ? null : item.id)}
                      style={{
                        background: approvedOrders.length > 0 ? '#ecfdf5' : '#f8fafc',
                        color: approvedOrders.length > 0 ? '#047857' : '#475569',
                        border: `1px solid ${approvedOrders.length > 0 ? '#a7f3d0' : '#cbd5e1'}`,
                        borderRadius: '8px',
                        padding: '4px 10px',
                        fontSize: '0.75rem',
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      {isExpanded
                        ? 'Ocultar tentativas/pagamentos'
                        : `${approvedOrders.length} pago(s) · ${item.recentOrders.length} registro(s)`}
                    </button>
                  )}
                </div>

                {isExpanded && item.recentOrders.length > 0 && (
                  <div style={{ background: '#f8fafc', borderRadius: '12px', border: '1px solid #e2e8f0', padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {item.recentOrders.map((ord) => {
                      const ok = ord.settled || ord.mpStatus === 'approved';
                      return (
                        <div
                          key={ord.id}
                          style={{
                            background: '#ffffff',
                            border: '1px solid #e2e8f0',
                            borderLeft: `4px solid ${ok ? '#16a34a' : ord.mpStatus === 'rejected' ? '#dc2626' : '#f59e0b'}`,
                            borderRadius: '10px',
                            padding: '10px 12px',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: '8px',
                            fontSize: '0.79rem',
                          }}
                        >
                          <div>
                            <strong style={{ color: '#0f172a' }}>{ord.payerName}</strong>{' '}
                            <span style={{ color: '#64748b' }}>· CPF {maskCpfPrivacy(ord.payerCpf)}</span>
                            <div style={{ color: '#64748b', fontSize: '0.74rem', marginTop: '2px' }}>
                              {ord.method === 'pix'
                                ? 'PIX'
                                : `Cartão (${ord.installments}x)`}{' '}
                              · {ord.mpPaymentId ? `MP #${ord.mpPaymentId} · ` : ''}
                              {formatDateTimePt(ord.paidAt || ord.createdAt)}
                            </div>
                          </div>
                          <div style={{ textAlign: 'right' }}>
                            <strong style={{ color: ok ? '#15803d' : '#475569', display: 'block' }}>
                              {formatCurrency(ord.totalWithInstallmentsCents ?? ord.chargedAmountCents)}
                            </strong>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, color: ok ? '#15803d' : ord.mpStatus === 'rejected' ? '#dc2626' : '#b45309' }}>
                              {ok ? '✓ Aprovado e no Financeiro' : ord.mpStatus === 'rejected' ? 'Recusado' : 'Aguardando'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ================= MODAL: CRIAR NOVO LINK DE PAGAMENTO ================= */}
      {createOpen && (
        <div
          className="modal-layer"
          style={{ zIndex: 99990 }}
          onClick={() => !submittingCreate && setCreateOpen(false)}
        >
          <div
            className="modal"
            style={{
              width: 'min(580px, calc(100vw - 20px))',
              maxHeight: '92vh',
              overflowY: 'auto',
              borderRadius: '22px',
              padding: '22px',
              background: '#ffffff',
              boxShadow: '0 24px 48px rgba(15, 23, 42, 0.25)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', paddingBottom: '12px', borderBottom: '1px solid #f1f5f9' }}>
              <div>
                <span style={{ fontSize: '0.72rem', fontWeight: 800, color: '#245d80', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                  Checkout Mercado Pago
                </span>
                <h3 style={{ margin: '2px 0 0', fontSize: '1.22rem', fontWeight: 800, color: '#0f172a' }}>
                  Novo Link de Pagamento
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                style={{ width: '32px', height: '32px', borderRadius: '50%', background: '#f1f5f9', border: 'none', cursor: 'pointer', color: '#475569', display: 'grid', placeItems: 'center' }}
              >
                <X size={16} />
              </button>
            </div>

            <form onSubmit={handleCreateSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#334155' }}>
                  Título do Pagamento / Serviço *
                </span>
                <input
                  type="text"
                  required
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="Ex: Sessão Individual de Hipnose Integrativa"
                  style={{ border: '1.5px solid #cbd5e1', borderRadius: '11px', padding: '10px 12px', fontSize: '0.9rem' }}
                />
              </label>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#334155' }}>
                    Valor que você quer receber (R$) *
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', border: '2px solid #245d80', borderRadius: '11px', padding: '8px 12px', background: '#f8fafc' }}>
                    <strong style={{ color: '#245d80' }}>R$</strong>
                    <input
                      type="text"
                      inputMode="decimal"
                      required
                      value={formAmountStr}
                      onChange={(e) => setFormAmountStr(formatMoneyWhileTyping(e.target.value))}
                      placeholder="0,00"
                      style={{ border: 'none', background: 'transparent', outline: 'none', width: '100%', fontSize: '1.1rem', fontWeight: 800, color: '#0f172a' }}
                    />
                  </div>
                </label>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', position: 'relative' }}>
                  <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#334155' }}>
                    Cliente (opcional — pode deixar livre)
                  </span>
                  <div
                    onClick={() => setClientPickerOpen((v) => !v)}
                    style={{
                      border: '1.5px solid #cbd5e1',
                      borderRadius: '11px',
                      padding: '10px 12px',
                      fontSize: '0.86rem',
                      background: '#ffffff',
                      cursor: 'pointer',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '6px',
                      minHeight: '44px',
                    }}
                  >
                    <span style={{ color: selectedClient ? '#0f172a' : '#94a3b8', fontWeight: selectedClient ? 700 : 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {selectedClient ? selectedClient.name : 'Qualquer cliente preenche na hora'}
                    </span>
                    {selectedClient && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setFormClientId(null);
                        }}
                        style={{ border: 'none', background: '#e2e8f0', borderRadius: '50%', width: '20px', height: '20px', display: 'grid', placeItems: 'center', cursor: 'pointer' }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  {clientPickerOpen && (
                    <div
                      style={{
                        position: 'absolute',
                        top: '100%',
                        left: 0,
                        right: 0,
                        zIndex: 40,
                        marginTop: '4px',
                        background: '#ffffff',
                        border: '1.5px solid #cbd5e1',
                        borderRadius: '12px',
                        boxShadow: '0 12px 26px rgba(15, 23, 42, 0.16)',
                        padding: '8px',
                      }}
                    >
                      <input
                        type="text"
                        value={clientSearch}
                        onChange={(e) => setClientSearch(e.target.value)}
                        placeholder="Digite nome ou telefone..."
                        autoFocus
                        style={{ width: '100%', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '7px 10px', fontSize: '0.82rem', marginBottom: '6px' }}
                      />
                      <div style={{ maxHeight: '160px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                        <button
                          type="button"
                          onClick={() => {
                            setFormClientId(null);
                            setClientPickerOpen(false);
                          }}
                          style={{ textAlign: 'left', background: !formClientId ? '#eaf3f8' : 'transparent', border: 'none', borderRadius: '8px', padding: '7px 10px', fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer', color: '#245d80' }}
                        >
                          Qualquer cliente (livre)
                        </button>
                        {filteredClients.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              setFormClientId(c.id);
                              setClientPickerOpen(false);
                            }}
                            style={{ textAlign: 'left', background: formClientId === c.id ? '#eaf3f8' : 'transparent', border: 'none', borderRadius: '8px', padding: '7px 10px', fontSize: '0.8rem', cursor: 'pointer', color: '#0f172a' }}
                          >
                            <strong>{c.name}</strong> {c.phone ? <span style={{ color: '#64748b' }}>· {c.phone}</span> : null}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <label style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#334155' }}>
                  Descrição / Instruções para a cliente (opcional)
                </span>
                <textarea
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="Ex: Atendimento integrativo · confirmação instantânea após pagamento"
                  style={{ border: '1.5px solid #cbd5e1', borderRadius: '11px', padding: '9px 12px', fontSize: '0.86rem', resize: 'vertical' }}
                />
              </label>

              {/* OPÇÕES DE PAGAMENTO */}
              <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '14px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <strong style={{ fontSize: '0.84rem', color: '#0f172a' }}>Opções de Pagamento Liberadas no Link:</strong>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      background: formAllowPix ? '#ecfdf5' : '#ffffff',
                      border: `1.5px solid ${formAllowPix ? '#10b981' : '#cbd5e1'}`,
                      borderRadius: '12px',
                      padding: '10px 12px',
                      cursor: 'pointer',
                    }}
                  >
                    <input type="checkbox" checked={formAllowPix} onChange={(e) => setFormAllowPix(e.target.checked)} />
                    <div>
                      <strong style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '0.85rem', color: '#065f46' }}>
                        <QrCode size={15} /> PIX
                      </strong>
                      <span style={{ fontSize: '0.73rem', color: '#64748b' }}>Com Nome e CPF</span>
                    </div>
                  </label>

                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      background: formAllowCard ? '#eff6ff' : '#ffffff',
                      border: `1.5px solid ${formAllowCard ? '#009ee3' : '#cbd5e1'}`,
                      borderRadius: '12px',
                      padding: '10px 12px',
                      cursor: 'pointer',
                    }}
                  >
                    <input type="checkbox" checked={formAllowCard} onChange={(e) => setFormAllowCard(e.target.checked)} />
                    <div>
                      <strong style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '0.85rem', color: '#0369a1' }}>
                        <CreditCard size={15} /> Cartão
                      </strong>
                      <span style={{ fontSize: '0.73rem', color: '#64748b' }}>Checkout na página</span>
                    </div>
                  </label>
                </div>

                {formAllowCard && (
                  <div style={{ background: '#ffffff', border: '1px solid #dbeafe', borderRadius: '12px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.84rem', fontWeight: 700, color: '#0f172a' }}>
                        <input
                          type="checkbox"
                          checked={formAllowInstallments}
                          onChange={(e) => setFormAllowInstallments(e.target.checked)}
                        />
                        <Layers size={15} color="#0284c7" /> Possibilitar parcelamento no cartão?
                      </label>

                      {formAllowInstallments ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span style={{ fontSize: '0.78rem', color: '#475569', fontWeight: 600 }}>Máximo:</span>
                          <select
                            value={formMaxInstallments}
                            onChange={(e) => setFormMaxInstallments(Number(e.target.value))}
                            style={{ border: '1.5px solid #93c5fd', borderRadius: '8px', padding: '5px 10px', fontSize: '0.82rem', fontWeight: 700, color: '#0369a1', background: '#f0f9ff' }}
                          >
                            {[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => (
                              <option key={n} value={n}>
                                Até {n}x
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : (
                        <span style={{ fontSize: '0.76rem', fontWeight: 700, color: '#64748b', background: '#f1f5f9', padding: '4px 10px', borderRadius: '999px' }}>
                          Somente à vista (1x)
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* Repasse de taxas e tipo de uso */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '4px' }}>
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', cursor: 'pointer', fontSize: '0.84rem', color: '#0f172a' }}>
                    <input
                      type="checkbox"
                      checked={formPassFees}
                      onChange={(e) => setFormPassFees(e.target.checked)}
                      style={{ marginTop: '3px' }}
                    />
                    <span>
                      <strong>Repassar taxas do Mercado Pago para a cliente</strong>
                      <span style={{ display: 'block', fontSize: '0.74rem', color: '#64748b', lineHeight: 1.4 }}>
                        Adiciona as taxas configuradas ({feeSettings.pixFeePercent}% PIX / {feeSettings.cardFeePercent}% Cartão 1x + juros das parcelas do MP) para você receber o valor base líquido.
                      </span>
                    </span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.82rem', color: '#334155' }}>
                    <input
                      type="checkbox"
                      checked={formSingleUse}
                      onChange={(e) => setFormSingleUse(e.target.checked)}
                    />
                    <span>
                      <strong>Uso único:</strong> encerrar link automaticamente após o 1º pagamento aprovado
                    </span>
                  </label>
                </div>
              </div>

              {/* PRÉVIA DO REPASSE EM TEMPO REAL */}
              {previewAmountCents > 0 && (
                <div style={{ background: '#f0f7fb', border: '1px solid #bae6fd', borderRadius: '14px', padding: '12px 14px', fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <strong style={{ color: '#1e3a8a', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Sparkles size={14} /> Prévia de Valores do Link:
                  </strong>
                  {formAllowPix && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#0f172a' }}>
                      <span>No PIX ({formPassFees ? `taxa ${feeSettings.pixFeePercent}% repassada` : 'sem repasse'}):</span>
                      <strong style={{ color: '#059669' }}>Cliente paga {formatCurrency(previewPix.totalCents)}</strong>
                    </div>
                  )}
                  {formAllowCard && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#0f172a' }}>
                      <span>No Cartão 1x ({formPassFees ? `taxa ${feeSettings.cardFeePercent}% repassada` : 'sem repasse'}):</span>
                      <strong style={{ color: '#0284c7' }}>Cliente paga {formatCurrency(previewCard.totalCents)}</strong>
                    </div>
                  )}
                  {formAllowCard && formAllowInstallments && (
                    <span style={{ fontSize: '0.73rem', color: '#475569' }}>
                      No parcelado (2x a {formMaxInstallments}x), o valor de cada parcela já com os encargos do Mercado Pago aparece na tela antes dela finalizar.
                    </span>
                  )}
                </div>
              )}

              {formError && (
                <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '10px 12px', borderRadius: '10px', fontSize: '0.82rem', fontWeight: 600 }}>
                  {formError}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  disabled={submittingCreate}
                  style={{ background: '#f1f5f9', color: '#334155', border: '1px solid #cbd5e1', borderRadius: '11px', padding: '10px 18px', fontSize: '0.85rem', fontWeight: 700, cursor: 'pointer' }}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={submittingCreate}
                  style={{
                    background: 'linear-gradient(135deg, #245d80 0%, #194866 100%)',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '11px',
                    padding: '10px 22px',
                    fontSize: '0.88rem',
                    fontWeight: 800,
                    cursor: submittingCreate ? 'wait' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '7px',
                  }}
                >
                  <Link2 size={16} />
                  {submittingCreate ? 'Gerando Link...' : 'Gerar Link de Pagamento'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================= MODAL: LINK PRONTO PARA ENVIAR ================= */}
      {readyLink && (
        <div
          className="modal-layer"
          style={{ zIndex: 99992 }}
          onClick={() => setReadyLink(null)}
        >
          <div
            className="modal"
            style={{
              width: 'min(480px, calc(100vw - 24px))',
              borderRadius: '22px',
              padding: '24px',
              background: '#ffffff',
              textAlign: 'center',
              boxShadow: '0 24px 48px rgba(15, 23, 42, 0.28)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ width: '58px', height: '58px', borderRadius: '50%', background: '#dcfce7', color: '#16a34a', display: 'grid', placeItems: 'center', margin: '0 auto 12px' }}>
              <CheckCircle2 size={32} />
            </div>
            <h3 style={{ margin: 0, fontSize: '1.22rem', fontWeight: 800, color: '#0f172a' }}>
              Link de Pagamento Gerado!
            </h3>
            <p style={{ margin: '6px 0 14px', fontSize: '0.85rem', color: '#64748b' }}>
              <strong>{readyLink.title}</strong> · Valor base {formatCurrency(readyLink.amountCents)}
            </p>

            <div style={{ background: '#f8fafc', border: '1.5px dashed #93c5fd', borderRadius: '12px', padding: '12px', fontSize: '0.8rem', fontWeight: 700, color: '#245d80', wordBreak: 'break-all', marginBottom: '16px' }}>
              {getCheckoutUrl(readyLink.slug)}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <button
                type="button"
                onClick={() => void copyCheckoutUrl(readyLink.slug)}
                style={{
                  background: '#245d80',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '12px',
                  padding: '12px 16px',
                  fontSize: '0.9rem',
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                }}
              >
                <Copy size={16} /> Copiar Link de Pagamento
              </button>

              <button
                type="button"
                onClick={() => openWhatsappShare(readyLink)}
                style={{
                  background: '#16a34a',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '12px',
                  padding: '12px 16px',
                  fontSize: '0.9rem',
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                }}
              >
                <Share2 size={16} /> Enviar no WhatsApp
              </button>

              <a
                href={getCheckoutUrl(readyLink.slug)}
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  background: '#f1f5f9',
                  color: '#334155',
                  border: '1px solid #cbd5e1',
                  borderRadius: '12px',
                  padding: '10px 16px',
                  fontSize: '0.84rem',
                  fontWeight: 700,
                  textDecoration: 'none',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                }}
              >
                <ExternalLink size={15} /> Visualizar Página do Cliente
              </a>

              <button
                type="button"
                onClick={() => setReadyLink(null)}
                style={{ marginTop: '4px', background: 'transparent', border: 'none', color: '#64748b', fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer' }}
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL: CONFIGURAR TAXAS MERCADO PAGO ================= */}
      {feesModalOpen && (
        <div
          className="modal-layer"
          style={{ zIndex: 99991 }}
          onClick={() => !savingFees && setFeesModalOpen(false)}
        >
          <div
            className="modal"
            style={{
              width: 'min(480px, calc(100vw - 24px))',
              borderRadius: '20px',
              padding: '22px',
              background: '#ffffff',
              boxShadow: '0 24px 48px rgba(15, 23, 42, 0.25)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', paddingBottom: '10px', borderBottom: '1px solid #f1f5f9' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.12rem', fontWeight: 800, color: '#0f172a' }}>
                  Taxas do Mercado Pago (Repasse)
                </h3>
                <span style={{ fontSize: '0.78rem', color: '#64748b' }}>
                  Ajuste conforme o plano de recebimento da conta Mercado Pago
                </span>
              </div>
              <button
                type="button"
                onClick={() => setFeesModalOpen(false)}
                style={{ width: '30px', height: '30px', borderRadius: '50%', background: '#f1f5f9', border: 'none', cursor: 'pointer', display: 'grid', placeItems: 'center' }}
              >
                <X size={15} />
              </button>
            </div>

            <form onSubmit={handleSaveFees} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                  Taxa do PIX (%)
                </label>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={editPixFee}
                    onChange={(e) => setEditPixFee(e.target.value)}
                    style={{ width: '110px', border: '1.5px solid #cbd5e1', borderRadius: '10px', padding: '8px 12px', fontSize: '0.94rem', fontWeight: 700 }}
                  />
                  <button type="button" onClick={() => setEditPixFee('0')} style={{ border: '1px solid #cbd5e1', background: '#f8fafc', borderRadius: '8px', padding: '6px 10px', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer' }}>
                    0% (Isento)
                  </button>
                  <button type="button" onClick={() => setEditPixFee('0.99')} style={{ border: '1px solid #cbd5e1', background: '#f8fafc', borderRadius: '8px', padding: '6px 10px', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer' }}>
                    0,99% (Padrão MP)
                  </button>
                </div>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                  Taxa Base Cartão de Crédito 1x (%)
                </label>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={editCardFee}
                    onChange={(e) => setEditCardFee(e.target.value)}
                    style={{ width: '110px', border: '1.5px solid #cbd5e1', borderRadius: '10px', padding: '8px 12px', fontSize: '0.94rem', fontWeight: 700 }}
                  />
                  <button type="button" onClick={() => setEditCardFee('4.98')} style={{ border: '1px solid #cbd5e1', background: '#f8fafc', borderRadius: '8px', padding: '6px 10px', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer' }}>
                    4,98% (Na hora)
                  </button>
                  <button type="button" onClick={() => setEditCardFee('3.98')} style={{ border: '1px solid #cbd5e1', background: '#f8fafc', borderRadius: '8px', padding: '6px 10px', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer' }}>
                    3,98% (14 dias)
                  </button>
                </div>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.84rem', color: '#0f172a', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={editPassDefault}
                  onChange={(e) => setEditPassDefault(e.target.checked)}
                />
                <span>Ativar repasse de taxas por padrão ao criar novos links</span>
              </label>

              <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px', padding: '10px 12px', fontSize: '0.76rem', color: '#475569', lineHeight: 1.45 }}>
                Quando o repasse estiver ligado, o sistema aplica o cálculo de acréscimo bruto (<em>gross-up</em>) para que o valor líquido depositado pelo Mercado Pago corresponda ao valor base digitado pela clínica. Em compras parceladas, os juros do parcelamento de 2x a 12x vêm direto do Mercado Pago e aparecem para a cliente na tela antes de confirmar.
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '4px' }}>
                <button
                  type="button"
                  onClick={() => setFeesModalOpen(false)}
                  style={{ background: '#f1f5f9', color: '#334155', border: '1px solid #cbd5e1', borderRadius: '10px', padding: '9px 16px', fontSize: '0.84rem', fontWeight: 700, cursor: 'pointer' }}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingFees}
                  style={{ background: '#245d80', color: '#ffffff', border: 'none', borderRadius: '10px', padding: '9px 18px', fontSize: '0.84rem', fontWeight: 800, cursor: 'pointer' }}
                >
                  {savingFees ? 'Salvando...' : 'Salvar Taxas'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {dialogNode}
    </div>
  );
}
