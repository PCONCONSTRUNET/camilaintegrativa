import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import {
  createPaymentLinkAdmin,
  listPaymentLinksAdmin,
} from '@/lib/payment-links';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }

  try {
    const data = await listPaymentLinksAdmin();
    return NextResponse.json(data, { headers: NO_STORE });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao listar links de pagamento.';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }

  try {
    const body = (await request.json().catch(() => ({}))) as {
      title?: string;
      description?: string | null;
      amountCents?: number;
      clientId?: string | null;
      sourcePaymentId?: string | null;
      allowPix?: boolean;
      allowCard?: boolean;
      allowInstallments?: boolean;
      maxInstallments?: number;
      passFeesToCustomer?: boolean;
      pixFeePercent?: number;
      cardFeePercent?: number;
      singleUse?: boolean;
    };

    const created = await createPaymentLinkAdmin(
      {
        title: String(body.title || ''),
        description: body.description ?? null,
        amountCents: Number(body.amountCents || 0),
        clientId: body.clientId || null,
        sourcePaymentId: body.sourcePaymentId || null,
        allowPix: body.allowPix,
        allowCard: body.allowCard,
        allowInstallments: body.allowInstallments,
        maxInstallments: body.maxInstallments,
        passFeesToCustomer: body.passFeesToCustomer,
        pixFeePercent: body.pixFeePercent,
        cardFeePercent: body.cardFeePercent,
        singleUse: body.singleUse,
      },
      user.userId
    );

    return NextResponse.json({ link: created }, { status: 201, headers: NO_STORE });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao criar link de pagamento.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
