import { NextRequest, NextResponse } from 'next/server';
import {
  syncMercadoPagoPaymentByMpId,
  verifyMercadoPagoWebhookSignature,
} from '@/lib/mercadopago';

export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json({ ok: true, webhook: 'mercadopago' });
}

export async function POST(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const rawBody = (await request.json().catch(() => ({}))) as {
      type?: string;
      topic?: string;
      action?: string;
      resource?: string | number;
      data?: { id?: string | number };
    };

    const eventType = String(
      rawBody.type || rawBody.topic || searchParams.get('type') || searchParams.get('topic') || ''
    ).toLowerCase();

    const resourceTail =
      typeof rawBody.resource === 'string'
        ? rawBody.resource.split('/').filter(Boolean).pop() || null
        : rawBody.resource != null
        ? String(rawBody.resource)
        : null;

    const dataId =
      searchParams.get('data.id') ||
      (rawBody.data?.id != null ? String(rawBody.data.id) : null) ||
      searchParams.get('id') ||
      (resourceTail && /^\d+$/.test(resourceTail) ? resourceTail : null);

    const xSignature = request.headers.get('x-signature');
    const xRequestId = request.headers.get('x-request-id');
    const sigCheck = verifyMercadoPagoWebhookSignature({
      xSignature,
      xRequestId,
      dataId,
    });

    if (!sigCheck.valid) {
      return NextResponse.json({ error: sigCheck.reason || 'Assinatura inválida.' }, { status: 401 });
    }

    if ((eventType === 'payment' || !eventType) && dataId && /^\d+$/.test(dataId)) {
      await syncMercadoPagoPaymentByMpId(dataId, true).catch((err) => {
        console.error('[webhook/mercadopago] Falha ao sincronizar pagamento', dataId, err);
      });
    }

    return NextResponse.json({ ok: true, received: true });
  } catch (err: unknown) {
    console.error('[webhook/mercadopago] Erro inesperado:', err);
    return NextResponse.json({ ok: true });
  }
}
