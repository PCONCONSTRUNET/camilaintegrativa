import { NextRequest, NextResponse } from 'next/server';
import { getCurrentClient } from '@/lib/auth';
import { getDatabase, IDS } from '@/lib/db';
import {
  createMercadoPagoCardPreference,
  createMercadoPagoPixOrder,
  getMercadoPagoPublicStatus,
  resolveAppBaseUrl,
  syncInvoiceMercadoPagoStatus,
} from '@/lib/mercadopago';

export const dynamic = 'force-dynamic';

async function verifyClientOwnsPayment(paymentId: string, clientId: string): Promise<boolean> {
  const db = getDatabase();
  const row = (await db
    .prepare('SELECT id FROM client_payments WHERE id = ? AND client_id = ? AND clinic_id = ?')
    .get(paymentId, clientId, IDS.clinic)) as { id: string } | undefined;
  return Boolean(row);
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ paymentId: string }> }
) {
  const clientSession = await getCurrentClient();
  if (!clientSession) {
    return NextResponse.json({ error: 'Sessão expirada. Faça login novamente.' }, { status: 401 });
  }

  const { paymentId } = await context.params;
  if (!(await verifyClientOwnsPayment(paymentId, clientSession.clientId))) {
    return NextResponse.json({ error: 'Fatura não encontrada.' }, { status: 404 });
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
  request: Request,
  context: { params: Promise<{ paymentId: string }> }
) {
  const clientSession = await getCurrentClient();
  if (!clientSession) {
    return NextResponse.json({ error: 'Sessão expirada. Faça login novamente.' }, { status: 401 });
  }

  const { paymentId } = await context.params;
  if (!(await verifyClientOwnsPayment(paymentId, clientSession.clientId))) {
    return NextResponse.json({ error: 'Fatura não encontrada.' }, { status: 404 });
  }

  const mpStatus = await getMercadoPagoPublicStatus();
  if (!mpStatus.connected) {
    return NextResponse.json(
      { error: 'O pagamento automático via Mercado Pago ainda não foi conectado pela clínica.' },
      { status: 422 }
    );
  }

  try {
    const body = (await request.json().catch(() => ({}))) as { mode?: 'pix' | 'card' };
    const mode = body.mode === 'card' ? 'card' : 'pix';

    if (mode === 'card') {
      const baseUrl = resolveAppBaseUrl(request);
      const checkout = await createMercadoPagoCardPreference(
        paymentId,
        {
          success: `${baseUrl}/cliente?tab=pagamentos&mp_return=success&paymentId=${encodeURIComponent(paymentId)}`,
          pending: `${baseUrl}/cliente?tab=pagamentos&mp_return=pending&paymentId=${encodeURIComponent(paymentId)}`,
          failure: `${baseUrl}/cliente?tab=pagamentos&mp_return=failure&paymentId=${encodeURIComponent(paymentId)}`,
        },
        request
      );
      return NextResponse.json({ mode: 'card', checkout }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const pix = await createMercadoPagoPixOrder(paymentId, request);
    return NextResponse.json({ mode: 'pix', pix }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Erro ao gerar cobrança no Mercado Pago.';
    return NextResponse.json({ error: message }, { status: 422 });
  }
}
