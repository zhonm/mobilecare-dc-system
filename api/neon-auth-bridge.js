import { neon } from '@neondatabase/serverless';

const SESSION_COOKIE_NAME = 'mdc_neon_auth_cookie';

function parseBody(body) {
  if (!body) return {};
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch { return {}; }
  }
  return typeof body === 'object' ? body : {};
}

function extractCookiePairs(setCookieHeader) {
  if (!setCookieHeader) return '';
  // Split multiple Set-Cookie headers safely (avoid splitting Expires=Mon, 30 Nov ...)
  const rawList = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : String(setCookieHeader).split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
  return rawList
    .map((c) => String(c).split(';')[0].trim())
    .filter((pair) => pair.includes('='))
    .join('; ');
}

function getSetCookieHeaders(headers) {
  if (typeof headers?.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const single = headers?.get?.('set-cookie');
  return single ? [single] : [];
}

function readCookieFromReq(req, name) {
  const cookieHeader = req.headers?.cookie || '';
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return part.slice(idx + 1).trim(); }
    }
  }
  return '';
}

function setSameOriginSessionCookie(res, req, value, maxAgeSeconds = 60 * 60 * 24 * 7) {
  const host = String(req.headers?.host || '');
  const isLocal = host.includes('localhost') || host.includes('127.0.0.1');
  const encoded = encodeURIComponent(value || '');
  const flags = [
    `${SESSION_COOKIE_NAME}=${encoded}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${value ? maxAgeSeconds : 0}`
  ];
  if (!isLocal) flags.push('Secure');
  res.setHeader('Set-Cookie', flags.join('; '));
}

function normalizeBetterAuthPassword(password) {
  const raw = String(password || '');
  // Better Auth requires >= 8 characters; pad legacy short passwords deterministically
  return raw.length >= 8 ? raw : `${raw}#Mdc2026!`;
}

function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

async function exchangeCookieForJwt(authUrl, origin, cookiePairs) {
  if (!cookiePairs) return null;
  const resp = await fetch(`${authUrl}/token`, {
    method: 'GET',
    headers: {
      Origin: origin,
      Cookie: cookiePairs,
      Accept: 'application/json'
    }
  });
  if (!resp.ok) return null;
  const data = await resp.json().catch(() => null);
  return data?.token || data?.jwt || null;
}

/**
 * Vercel Serverless Function (and local Vite dev middleware) that bridges:
 *  - Pre-login credential verification against migrated public.profiles
 *  - Same-origin Neon Better Auth sign-in + auto-provisioning + Cookie-to-JWT exchange
 *    (eliminates third-party cookie blocking in Safari/Chrome/Edge!)
 *  - Silent JWT refresh via HttpOnly same-origin session cookie
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: { message: 'Method not allowed' } });
  }

  const dbUrl =
    process.env.NEON_DATABASE_URL_POOLED ||
    process.env.DATABASE_URL ||
    process.env.NEON_DATABASE_URL_DIRECT ||
    '';
  const authUrl = (
    process.env.VITE_NEON_AUTH_URL ||
    process.env.NEON_AUTH_URL ||
    ''
  ).replace(/\/+$/, '');

  if (!dbUrl) {
    return res.status(500).json({ error: { message: 'Neon database URL not configured on server' } });
  }

  const body = parseBody(req.body);
  const action = String(body.action || '').trim();
  const params = body.params && typeof body.params === 'object' ? body.params : {};
  const origin = req.headers?.origin || `https://${req.headers?.host || 'localhost:5173'}`;
  const sql = neon(dbUrl);

  try {
    if (action === 'verify_login_credentials') {
      const email = String(params.p_email || '').trim();
      const password = params.p_password === undefined || params.p_password === null ? null : String(params.p_password);
      if (!email) {
        return res.status(400).json({ data: null, error: { message: 'Email is required' } });
      }
      const rows = password !== null
        ? await sql`SELECT public.verify_login_credentials(${email}, ${password}) AS result`
        : await sql`SELECT public.verify_login_credentials(${email}) AS result`;
      let result = rows?.[0]?.result ?? null;
      if (result && typeof result === 'object' && result.site_id && !result.site_code) {
        try {
          const siteRows = await sql`SELECT id, code, name FROM public.sites WHERE id = ${result.site_id}::uuid LIMIT 1`;
          if (siteRows?.[0]) {
            result = {
              ...result,
              site_code: siteRows[0].code,
              siteCode: siteRows[0].code,
              site_name: siteRows[0].name,
              siteName: siteRows[0].name
            };
          }
        } catch {
          // Non-fatal if site lookup is unavailable
        }
      }
      return res.status(200).json({ data: result, error: null });
    }

    if (action === 'set_initial_user_password') {
      const email = String(params.p_email || '').trim();
      const newPassword = String(params.p_password || params.p_new_password || '');
      const passwordHash = params.p_password_hash ? String(params.p_password_hash) : null;
      if (!email || !newPassword) {
        return res.status(400).json({ data: null, error: { message: 'Email and password are required' } });
      }
      const rows = passwordHash
        ? await sql`SELECT public.set_initial_user_password(${email}, ${newPassword}, ${passwordHash}) AS result`
        : await sql`SELECT public.set_initial_user_password(${email}, ${newPassword}) AS result`;
      let result = rows?.[0]?.result ?? true;
      if (result && typeof result === 'object' && result.site_id && !result.site_code) {
        try {
          const siteRows = await sql`SELECT id, code, name FROM public.sites WHERE id = ${result.site_id}::uuid LIMIT 1`;
          if (siteRows?.[0]) {
            result = {
              ...result,
              site_code: siteRows[0].code,
              siteCode: siteRows[0].code,
              site_name: siteRows[0].name,
              siteName: siteRows[0].name
            };
          }
        } catch {
          // Non-fatal if site lookup is unavailable
        }
      }
      return res.status(200).json({ data: result, error: null });
    }

    if (action === 'sign_in_and_get_jwt') {
      const email = String(params.email || '').trim().toLowerCase();
      const rawPassword = String(params.password || '');
      if (!email || !rawPassword) {
        return res.status(400).json({ session: null, error: { message: 'Email and password are required' } });
      }
      if (!authUrl) {
        return res.status(500).json({ session: null, error: { message: 'Neon Auth URL not configured on server' } });
      }

      const baPassword = normalizeBetterAuthPassword(rawPassword);

      // 1. Try direct Better Auth sign-in
      let authResp = await fetch(`${authUrl}/sign-in/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ email, password: baPassword })
      });
      let authData = await authResp.json().catch(() => ({}));
      let cookiePairs = extractCookiePairs(getSetCookieHeaders(authResp.headers));

      // 2. First-login migration: if not in Better Auth yet, verify against migrated public.profiles and auto-provision
      if (!authResp.ok) {
        const verifiedRows = await sql`SELECT public.verify_login_credentials(${email}, ${rawPassword}) AS result`;
        const prof = verifiedRows?.[0]?.result || null;
        const isValid = Boolean(prof && (prof.password_valid === true || prof.is_valid === true || prof.valid === true) && prof.is_active !== false);

        if (!isValid) {
          return res.status(401).json({ session: null, error: { message: 'Invalid login credentials' } });
        }

        const fullName = prof.full_name || prof.fullName || email.split('@')[0];
        const signUpResp = await fetch(`${authUrl}/sign-up/email`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: origin },
          body: JSON.stringify({ email, password: baPassword, name: fullName })
        });
        const signUpData = await signUpResp.json().catch(() => ({}));
        const signUpCookies = extractCookiePairs(getSetCookieHeaders(signUpResp.headers));

        if (signUpResp.ok && signUpCookies) {
          authResp = signUpResp;
          authData = signUpData;
          cookiePairs = signUpCookies;
        } else {
          // User may already exist in Better Auth with an older password; retry sign-in
          authResp = await fetch(`${authUrl}/sign-in/email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: origin },
            body: JSON.stringify({ email, password: baPassword })
          });
          authData = await authResp.json().catch(() => ({}));
          cookiePairs = extractCookiePairs(getSetCookieHeaders(authResp.headers));
        }
      }

      if (!authResp.ok || !cookiePairs) {
        return res.status(401).json({
          session: null,
          error: { message: authData?.message || authData?.error || 'Unable to establish Neon Auth session' }
        });
      }

      // 3. Exchange Better Auth session cookie for EdDSA JWT (server-side, immune to 3rd-party cookie blocking)
      const jwt = await exchangeCookieForJwt(authUrl, origin, cookiePairs);
      if (!jwt) {
        return res.status(502).json({
          session: null,
          error: { message: 'Neon Auth session established but JWT exchange failed' }
        });
      }

      // Store Better Auth session cookie inside a same-origin HttpOnly cookie for future silent JWT refreshes
      setSameOriginSessionCookie(res, req, cookiePairs);

      const jwtPayload = decodeJwtPayload(jwt);
      const userObj = {
        id: authData?.user?.id || jwtPayload?.sub || email,
        email: authData?.user?.email || jwtPayload?.email || email,
        user_metadata: {
          full_name: authData?.user?.name || ''
        }
      };

      return res.status(200).json({
        session: {
          access_token: jwt,
          refresh_token: cookiePairs,
          token_type: 'bearer',
          expires_at: jwtPayload?.exp || Math.floor(Date.now() / 1000) + 900,
          user: userObj
        },
        user: userObj,
        error: null
      });
    }

    if (action === 'refresh_jwt') {
      if (!authUrl) {
        return res.status(500).json({ jwt: null, error: { message: 'Neon Auth URL not configured on server' } });
      }
      const cookiePairs = readCookieFromReq(req, SESSION_COOKIE_NAME) || String(params.refresh_token || '').trim();
      if (!cookiePairs) {
        // Normal unauthenticated state (e.g. login screen before sign-in): return 200 with jwt: null
        return res.status(200).json({ jwt: null, authenticated: false, error: null });
      }
      const jwt = await exchangeCookieForJwt(authUrl, origin, cookiePairs);
      if (!jwt) {
        // Clear expired session cookie and report unauthenticated cleanly without noisy 401 errors
        setSameOriginSessionCookie(res, req, '', 0);
        return res.status(200).json({ jwt: null, authenticated: false, expired: true, error: null });
      }
      setSameOriginSessionCookie(res, req, cookiePairs);
      const jwtPayload = decodeJwtPayload(jwt);
      return res.status(200).json({
        jwt,
        authenticated: true,
        expires_at: jwtPayload?.exp || Math.floor(Date.now() / 1000) + 900,
        error: null
      });
    }

    if (action === 'sign_out') {
      const cookiePairs = readCookieFromReq(req, SESSION_COOKIE_NAME) || String(params.refresh_token || '').trim();
      setSameOriginSessionCookie(res, req, '', 0);
      if (authUrl && cookiePairs) {
        await fetch(`${authUrl}/sign-out`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookiePairs },
          body: '{}'
        }).catch(() => {});
      }
      return res.status(200).json({ ok: true, error: null });
    }

    if (action === 'fetch_large_saved_record') {
      const recordId = String(params.id || '').trim();
      if (!recordId) {
        return res.status(400).json({ data: null, error: { message: 'Record id is required' } });
      }
      // Require an active authenticated Neon Better Auth session before reading large snapshots
      const cookiePairs = readCookieFromReq(req, SESSION_COOKIE_NAME) || String(params.refresh_token || '').trim();
      if (!authUrl || !cookiePairs) {
        return res.status(401).json({ data: null, error: { message: 'Authentication required' } });
      }
      const verifiedJwt = await exchangeCookieForJwt(authUrl, origin, cookiePairs);
      if (!verifiedJwt) {
        return res.status(401).json({ data: null, error: { message: 'Invalid or expired Neon session' } });
      }
      // Block sensitive internal user registry from being read via large-record fallback
      if (recordId === 'master_users_registry') {
        return res.status(403).json({ data: null, error: { message: 'Forbidden record' } });
      }
      const rows = await sql`SELECT * FROM public.saved_records WHERE id = ${recordId} LIMIT 1`;
      return res.status(200).json({ data: rows?.[0] ?? null, error: null });
    }

    return res.status(400).json({ data: null, error: { message: `Unsupported bridge action: ${action}` } });
  } catch (err) {
    return res.status(500).json({
      data: null,
      error: { message: err?.message || 'Neon auth bridge error' }
    });
  }
}
