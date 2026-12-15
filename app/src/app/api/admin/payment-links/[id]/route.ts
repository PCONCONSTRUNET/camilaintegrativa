import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import {
  deletePaymentLinkAdmin,
  updatePaymentLinkAdmin,
} from '@/lib/payment-links';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }

  const { id } = await context.params;
  try {
    const body = (await request.json().catch(() => ({}))) as {
      status?: 'ativo' | 'pausado' | 'cancelado';
      title?: string;
      description?: string | null;
      allowPix?: boolean;
      allowCard?: boolean;
      allowInstallments?: boolean;
      maxInstallments?: number;
      passFeesToCustomer?: boolean;
      singleUse?: boolean;
    };

    const updated = await updatePaymentLinkAdmin(id, body);
    return NextResponse.json({ link: updated }, { headers: NO_STORE });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao atualizar link de pagamento.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }

  const { id } = await context.params;
  try {
    await deletePaymentLinkAdmin(id);
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Erro ao excluir link de pagamento.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
