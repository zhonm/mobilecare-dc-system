import { PostgrestClient } from '@supabase/postgrest-js';

const NEON_SESSION_STORAGE_KEY = 'neon-mdc-auth-session';

function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const json = typeof atob === 'function'
      ? atob(padded)
      : Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function isValidJwtFormat(token) {
  return typeof token === 'string' && token.split('.').length === 3;
}

function readStoredNeonSession() {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(NEON_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // Discard stale non-JWT sessions from earlier adapter versions
    if (parsed && parsed.access_token && !isValidJwtFormat(parsed.access_token)) {
      window.localStorage.removeItem(NEON_SESSION_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredNeonSession(session) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (!session) {
      window.localStorage.removeItem(NEON_SESSION_STORAGE_KEY);
    } else {
      window.localStorage.setItem(NEON_SESSION_STORAGE_KEY, JSON.stringify(session));
    }
  } catch {
    // Ignore storage quota / private mode errors
  }
}

function isJwtExpiringSoon(jwt, bufferSeconds = 60) {
  const payload = decodeJwtPayload(jwt);
  if (!payload || !payload.exp) return true;
  const nowSec = Math.floor(Date.now() / 1000);
  return payload.exp - nowSec <= bufferSeconds;
}

/**
 * Creates a drop-in Supabase-compatible client backed by:
 *  - Neon Data API (PostgREST-compatible REST endpoint)
 *  - Same-origin /api/neon-auth-bridge for Neon Better Auth Cookie -> JWT exchange
 *    (avoids Safari/Chrome third-party cookie blocking!)
 *  - Browser BroadcastChannel shim for cross-tab realtime events
 */
export function createNeonCompatClient({ dataApiUrl }) {
  const cleanDataApiUrl = String(dataApiUrl || '').replace(/\/+$/, '');

  let cachedSession = readStoredNeonSession();
  let refreshPromise = null;
  let noActiveSessionConfirmed = false;
  const authListeners = new Set();

  const notifyAuthListeners = (event, session) => {
    authListeners.forEach((cb) => {
      try { cb(event, session); } catch {}
    });
  };

  const callAuthBridge = async (action, params = {}) => {
    const resp = await fetch('/api/neon-auth-bridge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ action, params })
    });
    const json = await resp.json().catch(() => ({ data: null, error: { message: `Bridge HTTP ${resp.status}` } }));
    if (!resp.ok && !json.error) {
      return { data: null, error: { message: `Bridge HTTP ${resp.status}` } };
    }
    return json;
  };

  const ensureFreshJwt = async ({ forceCheck = false } = {}) => {
    if (!cachedSession) {
      cachedSession = readStoredNeonSession();
    }
    if (cachedSession?.access_token && !isJwtExpiringSoon(cachedSession.access_token, 60)) {
      noActiveSessionConfirmed = false;
      return cachedSession.access_token;
    }

    // Avoid repeatedly hitting /api/neon-auth-bridge when we already confirmed no active session
    if (!forceCheck && noActiveSessionConfirmed && !cachedSession?.refresh_token) {
      return null;
    }

    if (!refreshPromise) {
      refreshPromise = (async () => {
        try {
          const res = await callAuthBridge('refresh_jwt', {
            refresh_token: cachedSession?.refresh_token || ''
          });
          if (res?.jwt && isValidJwtFormat(res.jwt)) {
            noActiveSessionConfirmed = false;
            const payload = decodeJwtPayload(res.jwt);
            cachedSession = {
              ...(cachedSession || {}),
              access_token: res.jwt,
              token_type: 'bearer',
              expires_at: res.expires_at || payload?.exp || Math.floor(Date.now() / 1000) + 900,
              user: cachedSession?.user || {
                id: payload?.sub || '',
                email: payload?.email || ''
              }
            };
            writeStoredNeonSession(cachedSession);
            notifyAuthListeners('TOKEN_REFRESHED', cachedSession);
            return res.jwt;
          }
          if (res?.authenticated === false || res?.expired) {
            noActiveSessionConfirmed = true;
            if (cachedSession && (!cachedSession.access_token || isJwtExpiringSoon(cachedSession.access_token, 0))) {
              cachedSession = null;
              writeStoredNeonSession(null);
            }
          }
        } catch {
          // Keep existing token if refresh fails transiently
        } finally {
          refreshPromise = null;
        }
        return isValidJwtFormat(cachedSession?.access_token) && !isJwtExpiringSoon(cachedSession.access_token, 0)
          ? cachedSession.access_token
          : null;
      })();
    }
    return refreshPromise;
  };

  const KNOWN_OVERSIZED_SAVED_RECORDS = new Set(['master_used_parts_registry']);

  const fetchLargeSavedRecordViaBridge = async (recordId, headers) => {
    const bridgeRes = await callAuthBridge('fetch_large_saved_record', {
      id: recordId,
      refresh_token: cachedSession?.refresh_token || ''
    });
    if (!bridgeRes?.error && bridgeRes?.data) {
      const acceptHeader = String(headers.get('Accept') || '');
      const wantsSingle = acceptHeader.includes('vnd.pgrst.object');
      const bodyPayload = wantsSingle ? bridgeRes.data : [bridgeRes.data];
      return new Response(JSON.stringify(bodyPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return null;
  };

  const neonAuthorizedFetch = async (input, init = {}) => {
    const headers = new Headers(init.headers || {});
    headers.delete('apikey');

    if (!headers.has('Authorization')) {
      const jwt = await ensureFreshJwt();
      if (jwt) {
        headers.set('Authorization', `Bearer ${jwt}`);
      } else {
        // Prevent unauthenticated requests from hitting Neon Data API and logging noisy 401 console errors
        return new Response(
          JSON.stringify({ code: 'PGRST301', message: 'Not authenticated' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    const reqUrl = typeof input === 'string' ? input : (input?.url || '');
    const method = String(init?.method || 'GET').toUpperCase();

    // Proactively route known >10MB saved_records (e.g. master_used_parts_registry) via bridge to avoid wasted 400 errors
    if (method === 'GET' && reqUrl.includes('/saved_records') && reqUrl.includes('id=eq.')) {
      const match = reqUrl.match(/[?&]id=eq\.([^&]+)/);
      const recordId = match ? decodeURIComponent(match[1]) : '';
      if (recordId && KNOWN_OVERSIZED_SAVED_RECORDS.has(recordId)) {
        try {
          const bridged = await fetchLargeSavedRecordViaBridge(recordId, headers);
          if (bridged) return bridged;
        } catch {
          // Fall through to standard PostgREST fetch
        }
      }
    }

    let response = await fetch(input, { ...init, headers });

    // If JWT just expired mid-flight (401), refresh once via same-origin HttpOnly cookie and retry
    if (response.status === 401 && cachedSession) {
      cachedSession = { ...cachedSession, access_token: '' };
      const freshJwt = await ensureFreshJwt({ forceCheck: true });
      if (freshJwt) {
        headers.set('Authorization', `Bearer ${freshJwt}`);
        response = await fetch(input, { ...init, headers });
      }
    }

    // Fallback for any other oversized saved_records (>10 MB Neon Data API single-response cap)
    if (response.status === 400 && method === 'GET' && reqUrl.includes('/saved_records') && reqUrl.includes('id=eq.')) {
      try {
        const cloned = response.clone();
        const errText = await cloned.text();
        if (/response is too large/i.test(errText)) {
          const match = reqUrl.match(/[?&]id=eq\.([^&]+)/);
          const recordId = match ? decodeURIComponent(match[1]) : '';
          if (recordId) {
            KNOWN_OVERSIZED_SAVED_RECORDS.add(recordId);
            const bridged = await fetchLargeSavedRecordViaBridge(recordId, headers);
            if (bridged) return bridged;
          }
        }
      } catch {
        // Fall through to original response
      }
    }

    return response;
  };

  const postgrest = new PostgrestClient(cleanDataApiUrl, {
    fetch: neonAuthorizedFetch
  });

  // Ensure PostgrestBuilder instances support .catch() and .finally() like native Promises
  try {
    const sampleBuilder = postgrest.from('_');
    let proto = Object.getPrototypeOf(sampleBuilder);
    while (proto && proto !== Object.prototype) {
      if (typeof proto.then === 'function') {
        if (typeof proto.catch !== 'function') {
          Object.defineProperty(proto, 'catch', {
            value(onRejected) {
              return this.then(undefined, onRejected);
            },
            configurable: true,
            writable: true
          });
        }
        if (typeof proto.finally !== 'function') {
          Object.defineProperty(proto, 'finally', {
            value(onFinally) {
              return this.then(
                (val) => Promise.resolve(onFinally?.()).then(() => val),
                (err) => Promise.resolve(onFinally?.()).then(() => { throw err; })
              );
            },
            configurable: true,
            writable: true
          });
        }
        break;
      }
      proto = Object.getPrototypeOf(proto);
    }
  } catch {
    // Non-fatal if prototype is frozen
  }

  const auth = {
    async getSession() {
      if (!cachedSession) {
        cachedSession = readStoredNeonSession();
      }
      if (!cachedSession?.access_token || isJwtExpiringSoon(cachedSession.access_token, 60)) {
        await ensureFreshJwt();
      }
      return { data: { session: cachedSession?.access_token ? cachedSession : null }, error: null };
    },

    async refreshSession() {
      if (cachedSession) {
        cachedSession = { ...cachedSession, access_token: '' };
      }
      noActiveSessionConfirmed = false;
      const freshJwt = await ensureFreshJwt({ forceCheck: true });
      if (!freshJwt) {
        return { data: { session: null, user: null }, error: { message: 'Unable to refresh Neon JWT' } };
      }
      return { data: { session: cachedSession, user: cachedSession?.user || null }, error: null };
    },

    async signInWithPassword({ email, password }) {
      const cleanEmail = String(email || '').trim().toLowerCase();
      const res = await callAuthBridge('sign_in_and_get_jwt', {
        email: cleanEmail,
        password
      });

      if (res?.error || !res?.session?.access_token) {
        return {
          data: { session: null, user: null },
          error: { message: res?.error?.message || 'Invalid login credentials' }
        };
      }

      noActiveSessionConfirmed = false;
      cachedSession = res.session;
      writeStoredNeonSession(cachedSession);
      notifyAuthListeners('SIGNED_IN', cachedSession);

      return { data: { session: cachedSession, user: res.user || cachedSession.user }, error: null };
    },

    async updateUser({ password } = {}) {
      if (!password) return { data: { user: cachedSession?.user || null }, error: null };
      // public.profiles password hash is updated via RPC; session stays valid
      return { data: { user: cachedSession?.user || null }, error: null };
    },

    async signOut() {
      const refreshToken = cachedSession?.refresh_token || '';
      cachedSession = null;
      noActiveSessionConfirmed = true;
      writeStoredNeonSession(null);
      notifyAuthListeners('SIGNED_OUT', null);

      try {
        await callAuthBridge('sign_out', { refresh_token: refreshToken });
      } catch {
        // Local sign-out already completed
      }
      return { error: null };
    },

    onAuthStateChange(callback) {
      if (typeof callback === 'function') {
        authListeners.add(callback);
        Promise.resolve().then(() => {
          try { callback('INITIAL_SESSION', cachedSession?.access_token ? cachedSession : null); } catch {}
        });
      }
      return {
        data: {
          subscription: {
            unsubscribe: () => authListeners.delete(callback)
          }
        }
      };
    }
  };

  // Lightweight BroadcastChannel-backed channel shim for cross-tab sync
  const activeChannels = new Set();
  const channel = (name) => {
    const broadcastHandlers = [];
    const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(`neon_rt_${name}`) : null;

    if (bc) {
      bc.onmessage = (ev) => {
        const msg = ev?.data;
        if (!msg) return;
        broadcastHandlers.forEach(({ event, cb }) => {
          if (!event || event === '*' || event === msg.event) {
            try { cb({ event: msg.event, payload: msg.payload }); } catch {}
          }
        });
      };
    }

    const ch = {
      topic: name,
      on(type, filter, cb) {
        if (type === 'broadcast' && typeof cb === 'function') {
          broadcastHandlers.push({ event: filter?.event, cb });
        }
        return ch;
      },
      subscribe(cb) {
        activeChannels.add(ch);
        if (typeof cb === 'function') {
          setTimeout(() => {
            try { cb('SUBSCRIBED'); } catch {}
          }, 0);
        }
        return ch;
      },
      async send({ type, event, payload } = {}) {
        if (type === 'broadcast' && bc) {
          try { bc.postMessage({ event, payload }); } catch {}
        }
        return 'ok';
      },
      unsubscribe() {
        activeChannels.delete(ch);
        if (bc) {
          try { bc.close(); } catch {}
        }
        return Promise.resolve('ok');
      }
    };
    return ch;
  };

  return {
    isNeon: true,
    from: (relation) => postgrest.from(relation),
    schema: (schemaName) => postgrest.schema(schemaName),
    rpc: (fn, params = {}, options) => {
      if ((fn === 'verify_login_credentials' || fn === 'set_initial_user_password') && !cachedSession?.access_token) {
        return callAuthBridge(fn, params);
      }
      if (fn === 'register_or_update_auth_user') {
        return Promise.resolve({ data: { ok: true, neonManaged: true }, error: null });
      }
      return postgrest.rpc(fn, params, options);
    },
    auth,
    channel,
    removeChannel: (ch) => (ch?.unsubscribe ? ch.unsubscribe() : Promise.resolve('ok')),
    removeAllChannels: () => Promise.all(Array.from(activeChannels).map((c) => c.unsubscribe()))
  };
}

export function clearStaleNeonAuthStorage() {
  writeStoredNeonSession(null);
}
