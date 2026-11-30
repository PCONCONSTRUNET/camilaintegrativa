import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { extractClientMetadata } from '@/lib/audit';
import { disconnectMercadoPago, getMercadoPagoAdminStatus } from '@/lib/mercadopago';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }

  try {
    const status = await getMercadoPagoAdminStatus(request);
    return NextResponse.json(status, { headers: NO_STORE });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Erro ao consultar conexão do Mercado Pago.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  }

  try {
    const clientMeta = extractClientMetadata(request);
    await disconnectMercadoPago(user.userId, clientMeta);
    const status = await getMercadoPagoAdminStatus(request);
    return NextResponse.json({ ok: true, ...status }, { headers: NO_STORE });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Erro ao desconectar Mercado Pago.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
