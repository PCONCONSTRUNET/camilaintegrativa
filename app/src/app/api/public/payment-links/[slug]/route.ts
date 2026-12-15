import { NextResponse } from 'next/server';
import { getPublicPaymentLinkBySlug } from '@/lib/payment-links';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  try {
    const link = await getPublicPaymentLinkBySlug(slug);
    if (!link) {
      return NextResponse.json({ error: 'Link de pagamento não encontrado.' }, { status: 404 });
    }
    return NextResponse.json({ link }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao carregar link de pagamento.';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
