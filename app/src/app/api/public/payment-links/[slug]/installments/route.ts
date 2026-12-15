import { NextRequest, NextResponse } from 'next/server';
import { getInstallmentsForPaymentLink } from '@/lib/payment-links';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const bin = request.nextUrl.searchParams.get('bin');

  try {
    const result = await getInstallmentsForPaymentLink(slug, bin);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao consultar parcelas no Mercado Pago.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
