export interface CaptchaVerifier {
  verify(token: string | null, remoteIp: string | null): Promise<{ ok: boolean; reason?: string }>;
}

export function createNoopCaptchaVerifier(): CaptchaVerifier {
  return { verify: async () => ({ ok: true }) };
}

export function createTurnstileCaptchaVerifier({
  secretKey,
  fetchImpl = fetch,
}: {
  secretKey: string;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}): CaptchaVerifier {
  if (!secretKey.trim()) throw new Error('CAPTCHA_SECRET_KEY is required for Turnstile');
  return {
    async verify(token, remoteIp) {
      if (!token) return { ok: false, reason: 'missing_token' };
      const body = new URLSearchParams({ secret: secretKey, response: token });
      if (remoteIp) body.set('remoteip', remoteIp);
      try {
        const response = await fetchImpl(
          'https://challenges.cloudflare.com/turnstile/v0/siteverify',
          {
            method: 'POST',
            body,
            signal: AbortSignal.timeout(5000),
            redirect: 'error',
          },
        );
        if (!response.ok) {
          await response.body?.cancel();
          return { ok: false, reason: 'unavailable' };
        }
        const data: unknown = await response.json();
        if (data && typeof data === 'object' && 'success' in data && data.success === true)
          return { ok: true };
        return { ok: false, reason: 'rejected' };
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
    },
  };
}

export function configuredCaptchaVerifier(): CaptchaVerifier {
  switch (process.env.CAPTCHA_PROVIDER?.trim()) {
    case undefined:
    case '':
    case 'none':
      return createNoopCaptchaVerifier();
    case 'turnstile':
      return createTurnstileCaptchaVerifier({ secretKey: process.env.CAPTCHA_SECRET_KEY ?? '' });
    default:
      throw new Error('Unsupported CAPTCHA_PROVIDER');
  }
}
