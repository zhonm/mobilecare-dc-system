import { neon } from '@neondatabase/serverless';

function parseBody(body) {
  if (!body) return {};
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch { return {}; }
  }
  return typeof body === 'object' ? body : {};
}

/**
 * Vercel Serverless Function (and local Vite dev middleware) that bridges
 * pre-login credential verification and first-time Supabase -> Neon Better Auth
 * account migration without exposing database credentials to the browser.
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
      return res.status(200).json({ data: rows?.[0]?.result ?? null, error: null });
    }

    if (action === 'set_initial_user_password') {
      const email = String(params.p_email || '').trim();
      const newPassword = String(params.p_new_password || '');
      if (!email || !newPassword) {
        return res.status(400).json({ data: null, error: { message: 'Email and password are required' } });
      }
      const rows = await sql`SELECT public.set_initial_user_password(${email}, ${newPassword}) AS result`;
      return res.status(200).json({ data: rows?.[0]?.result ?? true, error: null });
    }

    if (action === 'ensure_neon_auth_user') {
      const email = String(params.email || '').trim().toLowerCase();
      const password = String(params.password || '');
      if (!email || !password) {
        return res.status(400).json({ ok: false, error: 'Email and password are required' });
      }
      if (!authUrl) {
        return res.status(500).json({ ok: false, error: 'Neon Auth URL not configured on server' });
      }

      // Strictly verify against migrated public.profiles password hash before provisioning Better Auth
      const verifiedRows = await sql`SELECT public.verify_login_credentials(${email}, ${password}) AS result`;
      const prof = verifiedRows?.[0]?.result || null;
      const isValid = Boolean(prof && (prof.password_valid === true || prof.is_valid === true || prof.valid === true) && prof.is_active !== false);

      if (!isValid) {
        return res.status(401).json({ ok: false, error: 'Invalid credentials' });
      }

      const fullName = prof.full_name || prof.fullName || email.split('@')[0];
      const origin = req.headers?.origin || `https://${req.headers?.host || 'localhost'}`;

      const signUpResp = await fetch(`${authUrl}/sign-up/email`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': origin
        },
        body: JSON.stringify({
          email,
          password,
          name: fullName
        })
      });

      // 200/201 = newly provisioned; 422/409 = already exists in Better Auth
      if (signUpResp.ok || signUpResp.status === 422 || signUpResp.status === 409) {
        return res.status(200).json({ ok: true, provisioned: signUpResp.ok });
      }

      const errText = await signUpResp.text().catch(() => '');
      return res.status(200).json({ ok: false, error: errText || `Auth provision status ${signUpResp.status}` });
    }

    return res.status(400).json({ data: null, error: { message: `Unsupported bridge action: ${action}` } });
  } catch (err) {
    return res.status(500).json({
      data: null,
      error: { message: err?.message || 'Neon auth bridge error' }
    });
  }
}
