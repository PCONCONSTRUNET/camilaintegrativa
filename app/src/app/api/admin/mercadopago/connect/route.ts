import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import {
  buildMercadoPagoAuthorizeUrl,
  createOAuthStateToken,
  getMercadoPagoRedirectUri,
  isMercadoPagoPlatformConfigured,
  resolveAppBaseUrl,
} from '@/lib/mercadopago';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await getCurrentUser();
  const baseUrl = resolveAppBaseUrl(request);

  if (!user) {
    return NextResponse.redirect(`${baseUrl}/entrar`);
  }

  const reqUrl = new URL(request.url);
  const rawReturn = reqUrl.searchParams.get('returnTo') || '/admin/configuracoes?section=gateway';
  const returnTo = rawReturn.startsWith('/admin') ? rawReturn : '/admin/configuracoes?section=gateway';

  if (!isMercadoPagoPlatformConfigured()) {
    return NextResponse.redirect(
      `${baseUrl}/admin/configuracoes?section=gateway&mp_status=error&mp_reason=platform_not_configured`
    );
  }

  const redirectUri = getMercadoPagoRedirectUri(request);
  const { stateToken, nonce, codeChallenge } = createOAuthStateToken({
    userId: user.userId,
    returnTo,
    redirectUri,
  });

  const authorizeUrl = buildMercadoPagoAuthorizeUrl({
    redirectUri,
    state: stateToken,
    codeChallenge,
  });

  const res = NextResponse.redirect(authorizeUrl);
  res.cookies.set('mp_oauth_nonce', nonce, {
    httpOnly: true,
    sameSite: 'lax',
    secure: baseUrl.startsWith('https://'),
    path: '/',
    maxAge: 900,
  });
  return res;
}
