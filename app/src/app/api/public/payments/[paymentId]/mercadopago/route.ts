import { NextRequest, NextResponse } from 'next/server';
import {
  createMercadoPagoCardPreference,
  createMercadoPagoPixOrder,
  getMercadoPagoPublicStatus,
  resolveAppBaseUrl,
  syncInvoiceMercadoPagoStatus,
  verifyPublicCheckoutToken,
} from '@/lib/mercadopago';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ paymentId: string }> }
) {
  const { paymentId } = await context.params;
  const token = request.nextUrl.searchParams.get('token');
  if (!verifyPublicCheckoutToken(paymentId, token)) {
    return NextResponse.json({ error: 'Token de checkout inválido ou expirado.' }, { status: 403 });
  }

  try {
    const mpPaymentIdHint =
      request.nextUrl.searchParams.get('mpPaymentId') ||
      request.nextUrl.searchParams.get('payment_id') ||
      request.nextUrl.searchParams.get('collection_id');
    const result = await syncInvoiceMercadoPagoStatus(paymentId, mpPaymentIdHint);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Erro ao consultar pagamento.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ paymentId: string }> }
) {
  const { paymentId } = await context.params;
  const body = (await request.json().catch(() => ({}))) as {
    mode?: 'pix' | 'card';
    token?: string;
  };
  const token = body.token || request.nextUrl.searchParams.get('token');
  if (!verifyPublicCheckoutToken(paymentId, token)) {
    return NextResponse.json({ error: 'Token de checkout inválido ou expirado.' }, { status: 403 });
  }

  const mpStatus = await getMercadoPagoPublicStatus();
  if (!mpStatus.connected) {
    return NextResponse.json(
      { error: 'O pagamento automático via Mercado Pago ainda não foi conectado.' },
      { status: 422 }
    );
  }

  try {
    const mode = body.mode === 'card' ? 'card' : 'pix';
    if (mode === 'card') {
      const baseUrl = resolveAppBaseUrl(request);
      const safeToken = encodeURIComponent(token!);
      const safePaymentId = encodeURIComponent(paymentId);
      const checkout = await createMercadoPagoCardPreference(
        paymentId,
        {
          success: `${baseUrl}/agendar?mp_return=success&paymentId=${safePaymentId}&checkoutToken=${safeToken}`,
          pending: `${baseUrl}/agendar?mp_return=pending&paymentId=${safePaymentId}&checkoutToken=${safeToken}`,
          failure: `${baseUrl}/agendar?mp_return=failure&paymentId=${safePaymentId}&checkoutToken=${safeToken}`,
        },
        request
      );
      return NextResponse.json({ mode: 'card', checkout }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const pix = await createMercadoPagoPixOrder(paymentId, request);
    return NextResponse.json({ mode: 'pix', pix }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Erro ao gerar pagamento no Mercado Pago.';
    return NextResponse.json({ error: message }, { status: 422 });
  }
}
