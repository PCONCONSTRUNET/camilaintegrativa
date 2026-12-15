import { NextResponse } from 'next/server';
import { checkAndSyncPaymentLinkOrder } from '@/lib/payment-links';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  context: { params: Promise<{ slug: string; orderId: string }> }
) {
  const { slug, orderId } = await context.params;
  try {
    const status = await checkAndSyncPaymentLinkOrder(slug, orderId);
    return NextResponse.json(status, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao consultar pagamento.';
    return NextResponse.json({ error: msg }, { status: 404 });
  }
}
