import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { extractClientMetadata } from '@/lib/audit';
import {
  exchangeMercadoPagoCode,
  resolveAppBaseUrl,
  verifyOAuthStateToken,
} from '@/lib/mercadopago';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const baseUrl = resolveAppBaseUrl(request);
  const user = await getCurrentUser();

  const buildReturnUrl = (targetPath: string, status: string, reason?: string) => {
    const url = new URL(targetPath.startsWith('/admin') ? targetPath : '/admin/configuracoes?section=gateway', baseUrl);
    url.searchParams.set('mp_status', status);
    if (reason) url.searchParams.set('mp_reason', reason);
    return url.toString();
  };

  if (!user) {
    return NextResponse.redirect(`${baseUrl}/entrar`);
  }

  const params = request.nextUrl.searchParams;
  const code = params.get('code');
  const state = params.get('state');
  const oauthError = params.get('error');
  const oauthErrorDesc = params.get('error_description');
  const cookieNonce = request.cookies.get('mp_oauth_nonce')?.value;

  const clearNonceAndRedirect = (destUrl: string) => {
    const res = NextResponse.redirect(destUrl);
    res.cookies.set('mp_oauth_nonce', '', { path: '/', maxAge: 0 });
    return res;
  };

  const parsedState = verifyOAuthStateToken(state);
  const returnPath = parsedState?.returnTo || '/admin/configuracoes?section=gateway';

  if (oauthError) {
    if (oauthError === 'access_denied') {
      return clearNonceAndRedirect(buildReturnUrl(returnPath, 'cancelled'));
    }
    return clearNonceAndRedirect(buildReturnUrl(returnPath, 'error', oauthErrorDesc || oauthError));
  }

  if (!code || !parsedState || !cookieNonce || parsedState.nonce !== cookieNonce || parsedState.userId !== user.userId) {
    return clearNonceAndRedirect(buildReturnUrl(returnPath, 'error', 'invalid_state'));
  }

  try {
    const clientMeta = extractClientMetadata(request);
    await exchangeMercadoPagoCode({
      code,
      redirectUri: parsedState.redirectUri,
      codeVerifier: parsedState.codeVerifier,
      actorUserId: user.userId,
      clientMeta,
    });
    return clearNonceAndRedirect(buildReturnUrl(returnPath, 'connected'));
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : 'exchange_failed';
    return clearNonceAndRedirect(buildReturnUrl(returnPath, 'error', reason));
  }
}
