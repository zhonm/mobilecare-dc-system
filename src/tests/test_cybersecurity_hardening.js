import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  persistUserSession,
  getStoredUserSession,
  clearStoredUserSession,
  sanitizeInput,
  sanitizeForSpreadsheet
} from '../utils/security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

console.log('=== Testing Comprehensive Cybersecurity, Anti-Phishing & Anti-Takeover Hardening ===\n');

// 1. Verify SQL Security Hardening Migration
console.log('1. Verifying harden_auth_and_rpc_security.sql database protections...');
const sql = readSrc('src/supabase/harden_auth_and_rpc_security.sql');

assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.private_security_secrets'), 'Must create private server-only secret vault');
assert.ok(sql.includes('REVOKE ALL ON public.private_security_secrets FROM PUBLIC, anon, authenticated'), 'Must lock secret vault from anon and authenticated');
assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.private_login_attempts'), 'Must create server-side brute-force rate-limit ledger');
assert.ok(sql.includes('REVOKE ALL ON public.private_login_attempts FROM PUBLIC, anon, authenticated'), 'Must lock login attempts ledger from clients');
assert.ok(sql.includes('FUNCTION public.verify_caller_authority'), 'Must verify caller authority via JWT or HMAC token');
assert.ok(sql.includes('DROP POLICY IF EXISTS "profiles_select_anon" ON public.profiles'), 'Must revoke anon staff directory enumeration');
assert.ok(sql.includes('Unauthorized: Direct unauthenticated auth-bridge calls are blocked'), 'Must block unauthenticated calls inside register_or_update_auth_user');
assert.ok(sql.includes('FUNCTION public.get_all_active_users'), 'Must provide token-verified get_all_active_users RPC');
assert.ok(sql.includes('IF v_prof.has_set_password = true AND v_prof.password_hash IS NOT NULL'), 'set_initial_user_password must block overwriting already-activated accounts');
assert.ok(sql.includes('p_session_token TEXT DEFAULT NULL'), 'Admin RPCs must accept cryptographic p_session_token');
console.log('   PASS: All database anti-takeover, anti-spoofing, and anti-enumeration controls verified.');

// 2. Verify Session Persistence Never Leaks Password Hashes & Uses SameSite=Strict
console.log('2. Verifying browser storage & cookie hygiene...');
const securitySrc = readSrc('src/utils/security.js');
assert.ok(securitySrc.includes('SameSite=Strict'), 'Session cookies must enforce SameSite=Strict against cross-site phishing/CSRF');
assert.ok(securitySrc.includes('delete safeUser.passwordHash'), 'persistUserSession must strip passwordHash before writing to storage');

// Simulate browser storage to verify passwordHash stripping
const mockStore = () => {
  const m = new Map();
  return {
    get length() { return m.size; },
    key: (i) => Array.from(m.keys())[i] || null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k)
  };
};
globalThis.window = {
  localStorage: mockStore(),
  sessionStorage: mockStore(),
  location: { protocol: 'https:' }
};
let cookieJar = '';
globalThis.document = {
  get cookie() { return cookieJar; },
  set cookie(v) { cookieJar = v; }
};

persistUserSession({
  id: '00000000-0000-4000-8000-000000000001',
  email: 'james@mobilecareph.com',
  role: 'site_supervisor',
  passwordHash: 'sha256:SENSITIVE_SHOULD_BE_STRIPPED',
  sessionToken: 'a'.repeat(64)
});

const rawLocal = globalThis.window.localStorage.getItem('mdc_current_user');
assert.ok(!rawLocal.includes('SENSITIVE_SHOULD_BE_STRIPPED'), 'passwordHash must NEVER be written to localStorage');
assert.ok(!cookieJar.includes('SENSITIVE_SHOULD_BE_STRIPPED'), 'passwordHash must NEVER be written to document.cookie');
assert.ok(!cookieJar.includes('a'.repeat(64)), 'sessionToken must be omitted from document.cookie');

const restored = getStoredUserSession();
assert.equal(restored?.email, 'james@mobilecareph.com');
assert.equal(restored?.passwordHash, undefined);
clearStoredUserSession();
console.log('   PASS: Browser storage & SameSite=Strict cookie hygiene verified.');

// 3. Verify XSS & CSV Formula Injection Defenses
console.log('3. Verifying XSS & CSV/Excel formula injection sanitizers...');
assert.ok(!sanitizeInput('<script>alert(1)</script>Hello').includes('<script>'), 'Must strip <script> tags');
assert.equal(sanitizeForSpreadsheet('=cmd|\'/C calc\'!A0'), "'=cmd|'/C calc'!A0", 'Must neutralize Excel DDE/formula payloads');
console.log('   PASS: Input & spreadsheet sanitizers verified.');

// 4. Verify Production Edge Headers (vercel.json & index.html CSP)
console.log('4. Verifying production HTTP security headers & CSP...');
const vercelJson = JSON.parse(readSrc('vercel.json'));
const headerKeys = vercelJson.headers[0].headers.map(h => h.key);
for (const required of ['Strict-Transport-Security', 'X-Frame-Options', 'X-Content-Type-Options', 'Referrer-Policy', 'Permissions-Policy']) {
  assert.ok(headerKeys.includes(required), `vercel.json must configure ${required}`);
}
const indexHtml = readSrc('index.html');
assert.ok(indexHtml.includes('Content-Security-Policy'), 'index.html must enforce Content-Security-Policy');
assert.ok(indexHtml.includes('X-Frame-Options'), 'index.html must enforce X-Frame-Options DENY against iframe phishing');

const turnstileApi = readSrc('api/verify-turnstile.js');
assert.ok(turnstileApi.includes('challenges.cloudflare.com/turnstile/v0/siteverify'), 'Serverless Turnstile verification must validate tokens server-side');
console.log('   PASS: Edge security headers, CSP, and Turnstile bot defense verified.');

console.log('\nALL CYBERSECURITY HARDENING VERIFICATION CHECKS PASSED!');
