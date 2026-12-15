import type { Metadata } from 'next';
import { getPublicPaymentLinkBySlug } from '@/lib/payment-links';
import { formatCurrency } from '@/lib/utils';
import CheckoutClientView from './checkout-client';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const link = await getPublicPaymentLinkBySlug(slug).catch(() => null);
  if (!link) {
    return {
      title: 'Link de Pagamento | Camila Machado',
      description: 'Ambiente seguro de pagamento da Clínica Camila Machado.',
    };
  }

  const baseValue = formatCurrency(link.amountCents);
  return {
    title: `${link.title} (${baseValue}) | Pagamento Camila Machado`,
    description:
      link.description ||
      `Pagamento seguro via PIX ou Cartão para ${link.title} no espaço de Camila Machado.`,
    robots: { index: false, follow: false },
  };
}

export default async function PublicPaymentLinkPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const initialLink = await getPublicPaymentLinkBySlug(slug).catch(() => null);

  return <CheckoutClientView slug={slug} initialLink={initialLink} />;
}
