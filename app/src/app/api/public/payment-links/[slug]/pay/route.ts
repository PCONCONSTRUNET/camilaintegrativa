import { NextResponse } from 'next/server';
import {
  createPaymentLinkCardOrder,
  createPaymentLinkPixOrder,
} from '@/lib/payment-links';

export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const body = (await request.json().catch(() => ({}))) as {
    method?: 'pix' | 'card';
    name?: string;
    cpf?: string;
    email?: string | null;
    phone?: string | null;
    token?: string;
    paymentMethodId?: string | null;
    issuerId?: string | null;
    bin?: string | null;
    installments?: number;
    deviceId?: string | null;
  };

  try {
    if (body.method === 'card') {
      const result = await createPaymentLinkCardOrder(
        slug,
        {
          name: String(body.name || ''),
          cpf: String(body.cpf || ''),
          email: body.email ?? null,
          phone: body.phone ?? null,
          token: String(body.token || ''),
          paymentMethodId: body.paymentMethodId ?? null,
          issuerId: body.issuerId ?? null,
          bin: body.bin ?? null,
          installments: body.installments,
          deviceId: body.deviceId ?? null,
        },
        request
      );
      return NextResponse.json({ method: 'card', ...result }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const pix = await createPaymentLinkPixOrder(
      slug,
      {
        name: String(body.name || ''),
        cpf: String(body.cpf || ''),
        email: body.email ?? null,
        phone: body.phone ?? null,
      },
      request
    );
    return NextResponse.json({ method: 'pix', pix }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Não foi possível processar o pagamento.';
    return NextResponse.json({ error: msg }, { status: 422 });
  }
}
