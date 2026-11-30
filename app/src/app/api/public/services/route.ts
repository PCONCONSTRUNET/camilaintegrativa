import { listPublicServices } from '@/lib/repository';
import { getClinicPixConfig } from '@/lib/pix-settings';
import { getMercadoPagoPublicStatus } from '@/lib/mercadopago';
import { processDue24hReminders } from '@/lib/whatsapp-reminders';
import { connection } from 'next/server';

export async function GET() {
  await connection();
  void processDue24hReminders({ opportunistic: true }).catch(() => null);
  const [services, pixConfig, mercadopago] = await Promise.all([
    listPublicServices(),
    getClinicPixConfig(),
    getMercadoPagoPublicStatus(),
  ]);
  return Response.json({ services, pixConfig, mercadopago });
}
