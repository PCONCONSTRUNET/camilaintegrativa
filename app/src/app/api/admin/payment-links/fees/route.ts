import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import {
  getMercadoPagoFeeSettings,
  saveMercadoPagoFeeSettings,
} from '@/lib/payment-links';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }

  try {
    const feeSettings = await getMercadoPagoFeeSettings();
    return NextResponse.json({ feeSettings }, { headers: NO_STORE });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao consultar taxas do Mercado Pago.';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }

  try {
    const body = (await request.json().catch(() => ({}))) as {
      pixFeePercent?: number;
      cardFeePercent?: number;
      passFeesDefault?: boolean;
      installmentExtraRates?: Record<string, number> | null;
    };

    const feeSettings = await saveMercadoPagoFeeSettings(
      {
        pixFeePercent: Number(body.pixFeePercent ?? 0.99),
        cardFeePercent: Number(body.cardFeePercent ?? 4.98),
        passFeesDefault: body.passFeesDefault !== false,
        installmentExtraRates: body.installmentExtraRates ?? null,
      },
      user.userId
    );

    return NextResponse.json({ ok: true, feeSettings }, { headers: NO_STORE });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao salvar taxas do Mercado Pago.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
