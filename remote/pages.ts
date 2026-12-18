// Login uses Supabase Auth UI (@supabase/auth-ui-react) via ESM CDN.
// Consent stays custom (OAuth approve/deny APIs are not part of Auth UI).

const SU = process.env.SUPABASE_URL ?? '';
const ANON = process.env.SUPABASE_ANON_KEY ?? '';

const SHELL = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title} - slashloop</title>
<style>
  :root { color-scheme: light; }
  * { font-family: Inter,system-ui,sans-serif; box-sizing: border-box; }
  body { background:#F1F2EF; color:#14181D; margin:0; min-height:100vh; display:grid; place-items:center; }
  .card { background:#fff; border:1px solid #E2E4DF; border-radius:14px; padding:28px; max-width:440px; width:calc(100% - 32px); }
  h1 { font-size:18px; margin:0 0 6px; }
  p { color:#3A424B; font-size:14px; line-height:1.5; margin:6px 0 16px; }
  .mono { font-family: 'IBM Plex Mono',monospace; font-size:12px; color:#6E7681; }
  button { cursor:pointer; border:none; border-radius:8px; padding:11px 16px; font-size:14px; font-weight:600; }
  .primary { background:#FF4D00; color:#fff; width:100%; }
  .ghost { background:transparent; color:#14181D; border:1px solid #E2E4DF; }
  .row { display:flex; gap:8px; }
  ul { margin:8px 0; padding-left:18px; }
  li { font-size:13px; color:#3A424B; }
  .err { color:#c0392b; font-size:13px; min-height:18px; }
  .logo { font-weight:800; font-size:16px; margin-bottom:8px; }
  .dot { color:#FF4D00; }
  #auth { margin-top:4px; }
  /* Align Auth UI primary with slashloop orange */
  #auth button[type="submit"] { background:#FF4D00 !important; }
</style>
</head>
  <body><div class="card">${body}</div></body></html>`;

/**
 * Testable mirrors of the redirect logic embedded in loginPage()'s browser
 * script above. The script is the runtime source of truth (it runs against
 * the live `location`); these exist so bun tests can pin the same semantics
 * without executing browser JS. Keep both sides in sync.
 */

/** Same-origin relative paths only; anything else falls back. */
export function safeRedirectTarget(value: unknown, fallback = '/'): string {
  if (typeof value !== 'string') return fallback;
  if (value.charAt(0) !== '/') return fallback;
  if (value.charAt(1) === '/' || value.charAt(1) === '\\') return fallback;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return fallback;
  return value;
}

/**
 * Resolve the post-login target for a login/authorize page visit.
 * Explicit ?redirect= wins (validated by safeRedirectTarget); OAuth entry
 * points (client_id/redirect_uri present) default to the full current
 * request so the authorize params survive the Supabase handoff; direct
 * visits fall back to '/'.
 */
export function defaultLoginRedirect(search: string, pathname: string): string {
  const query = search ? (search.startsWith('?') ? search : `?${search}`) : '';
  const params = new URLSearchParams(query);
  const explicit = params.get('redirect');
  if (explicit) return explicit;
  if (params.get('client_id') || params.get('redirect_uri')) return `${pathname}${query}`;
  return '/';
}

export function loginPage(): string {
  return SHELL('Sign in', `
    <div class="logo">slashloop<span class="dot">/</span></div>
    <h1>Sign in to authorize</h1>
    <p>Sign in to your slashloop account to approve AI-agent access.</p>
    <div id="auth"></div>
    <p class="err" id="err"></p>
    <script type="importmap">
    {
      "imports": {
        "react": "https://esm.sh/react@18.3.1",
        "react/jsx-runtime": "https://esm.sh/react@18.3.1/jsx-runtime",
        "react-dom": "https://esm.sh/react-dom@18.3.1",
        "react-dom/client": "https://esm.sh/react-dom@18.3.1/client",
        "@supabase/supabase-js": "https://esm.sh/@supabase/supabase-js@2.110.7",
        "@supabase/auth-ui-react": "https://esm.sh/@supabase/auth-ui-react@0.4.7?deps=react@18.3.1,react-dom@18.3.1,@supabase/supabase-js@2.110.7",
        "@supabase/auth-ui-shared": "https://esm.sh/@supabase/auth-ui-shared@0.1.8"
      }
    }
    </script>
    <script type="module">
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import { createClient } from '@supabase/supabase-js';
      import { Auth } from '@supabase/auth-ui-react';
      import { ThemeSupa } from '@supabase/auth-ui-shared';

      const supabase = createClient(${JSON.stringify(SU)}, ${JSON.stringify(ANON)});
      const params = new URLSearchParams(location.search);
      const selfUrl = location.pathname + location.search;
      // MCP OAuth clients send standard params (client_id/redirect_uri/...)
      // and no ?redirect=. Default to the full current authorize request so
      // it survives the Supabase redirectTo handoff; direct (non-OAuth)
      // visits keep the old '/' fallback. (Keep in sync with
      // defaultLoginRedirect() in this module.)
      function defaultRedirect() {
        const explicit = params.get('redirect');
        if (explicit) return explicit;
        if (params.get('client_id') || params.get('redirect_uri')) return selfUrl;
        return '/';
      }
      // Same-origin relative paths only — absolute, protocol-relative and
      // backslash-smuggled values fall back. (Keep in sync with
      // safeRedirectTarget() in this module.)
      function safeRedirect(value, fallback) {
        if (typeof value !== 'string') return fallback;
        if (value.charAt(0) !== '/') return fallback;
        if (value.charAt(1) === '/' || value.charAt(1) === '\\\\') return fallback;
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return fallback;
        return value;
      }
      const redirect = safeRedirect(defaultRedirect(), '/');
      const redirectTo = location.origin + '/login?redirect=' + encodeURIComponent(redirect);
      const errEl = document.getElementById('err');

      // Signed in on the authorize URL itself: the provider can only mint
      // the code server-side, so POST the original query with the Supabase
      // access token and follow the returned client redirect_uri. A plain
      // location.href = redirect here would reload this same page forever.
      async function completeAuthorize() {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session && session.access_token;
        if (!token) { location.href = redirect; return; }
        try {
          const res = await fetch('/api/oauth/authorize/complete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ query: location.search }),
          });
          const data = await res.json().catch(function () { return {}; });
          if (res.ok && data && typeof data.redirectTo === 'string' && data.redirectTo) {
            location.href = data.redirectTo;
            return;
          }
          errEl.textContent = (data && data.error) || 'Authorization failed. Please reconnect from your app.';
        } catch (e) {
          errEl.textContent = 'Authorization failed. Please reconnect from your app.';
        }
      }

      // Already signed in (including return from Google OAuth).
      const { data: { user } } = await supabase.auth.getUser();
      if (user) {
        if (redirect === selfUrl) { await completeAuthorize(); }
        else { location.href = redirect; }
      }

      supabase.auth.onAuthStateChange((event, session) => {
        if (session && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED')) {
          if (event === 'SIGNED_IN') {
            const now = location.pathname + location.search;
            if (redirect === now) { completeAuthorize(); }
            else { location.href = redirect; }
          }
        }
      });

      createRoot(document.getElementById('auth')).render(
        createElement(Auth, {
          supabaseClient: supabase,
          view: 'sign_in',
          providers: ['google', 'github'],
          redirectTo,
          onlyThirdPartyProviders: false,
          magicLink: false,
          showLinks: true,
          appearance: {
            theme: ThemeSupa,
            variables: {
              default: {
                colors: {
                  brand: '#FF4D00',
                  brandAccent: '#E04500',
                },
              },
            },
          },
          localization: {
            variables: {
              sign_in: {
                email_label: 'Email',
                password_label: 'Password',
                button_label: 'Sign in',
                social_provider_text: 'Continue with {{provider}}',
              },
            },
          },
        }),
      );
    </script>
  `);
}

export function consentPage(): string {
  return SHELL('Authorize', `
    <div class="logo">slashloop<span class="dot">/</span></div>
    <div id="state"><p class="mono">Loading authorization request...</p></div>
    <div id="ui" style="display:none">
      <h1 id="title">Authorize an app</h1>
      <p>An AI application wants to access your slashloop account.</p>
      <p><strong>App:</strong> <span id="client"></span></p>
      <p><strong>Redirect:</strong> <span id="redir" class="mono"></span></p>
      <div id="scopesWrap" style="display:none">
        <p><strong>Requested permissions:</strong></p>
        <ul id="scopes"></ul>
      </div>
      <div class="row" style="margin-top:14px">
        <button class="primary" id="approve" style="flex:2">Approve</button>
        <button class="ghost" id="deny" style="flex:1">Deny</button>
      </div>
      <div class="err" id="err"></div>
    </div>
    <script type="module">
      import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.110.7';
      const supa = createClient(${JSON.stringify(SU)}, ${JSON.stringify(ANON)});
      const id = new URLSearchParams(location.search).get('authorization_id');
      const here = location.pathname + location.search;

      function friendlyError(error) {
        let code = error && error.code, msg = error && error.message;
        if (msg && msg.trim().charAt(0) === '{') {
          try { const p = JSON.parse(msg); code = code || p.code; msg = p.message || p.msg || msg; } catch (e) {}
        }
        if (code === 'oauth_authorization_not_found' || (msg || '').indexOf('authorization not found') >= 0) {
          return 'This authorization request expired or was already used. Close this tab and start a fresh connection from Claude Desktop.';
        }
        return msg || 'Something went wrong. Please reconnect from Claude Desktop.';
      }

      async function run() {
        if (!id) { document.getElementById('state').innerHTML = '<p class="err">Missing authorization_id.</p>'; return; }
        const { data: { user } } = await supa.auth.getUser();
        if (!user) { location.href = '/login?redirect=' + encodeURIComponent(here); return; }

        const { data, error } = await supa.auth.oauth.getAuthorizationDetails(id);
        if (error) { document.getElementById('state').innerHTML = '<p class="err">' + friendlyError(error) + '</p>'; return; }
        if (data && data.redirect_url && !data.client) { location.href = data.redirect_url; return; }

        document.getElementById('state').style.display = 'none';
        document.getElementById('ui').style.display = 'block';
        document.getElementById('title').textContent = 'Authorize ' + (data.client?.name || 'an app');
        document.getElementById('client').textContent = data.client?.name || 'Unknown';
        document.getElementById('redir').textContent = data.redirect_uri || '';
        const scopes = (data.scope || '').trim();
        if (scopes) {
          document.getElementById('scopesWrap').style.display = 'block';
          document.getElementById('scopes').innerHTML = scopes.split(' ')
            .map(function (s) { return '<li>' + s + '</li>'; }).join('');
        }

        let busy = false;
        async function decide(action) {
          if (busy) return;
          busy = true;
          const approveBtn = document.getElementById('approve');
          const denyBtn = document.getElementById('deny');
          approveBtn.disabled = true; denyBtn.disabled = true; approveBtn.textContent = 'Authorizing…';
          document.getElementById('err').textContent = '';
          const fn = action === 'approve' ? supa.auth.oauth.approveAuthorization : supa.auth.oauth.denyAuthorization;
          try {
            const { data: r, error } = await fn(id);
            if (error) {
              document.getElementById('err').textContent = friendlyError(error);
              busy = false; approveBtn.disabled = false; denyBtn.disabled = false; approveBtn.textContent = 'Approve';
              return;
            }
            location.href = r.redirect_url;
          } catch (e) {
            document.getElementById('err').textContent = friendlyError(e);
            busy = false; approveBtn.disabled = false; denyBtn.disabled = false; approveBtn.textContent = 'Approve';
          }
        }
        document.getElementById('approve').onclick = function () { decide('approve'); };
        document.getElementById('deny').onclick = function () { decide('deny'); };
      }
      run();
    </script>
  `);
}

/** The Slashloop iOS app's App Store listing (app 6848631972). */
export const APP_STORE_URL = 'https://apps.apple.com/app/id6848631972';

/**
 * /app/pair — sign the Slashloop iOS app in (SLA-1953, api/app-pair.ts).
 *
 *   default      shows a QR (slashloop://pair?code=…) to scan with the app;
 *                the code lives 2 minutes, so the page re-mints it.
 *   ?mode=app    the in-app web sign-in (Google/GitHub/email): mints a code
 *                bound to the app's PKCE ?challenge= and hands it back by
 *                redirecting to slashloop://pair, which the app's
 *                ASWebAuthenticationSession catches.
 *
 * The QR page also offers the App Store install (badge + a second QR) for
 * visitors who don't have the app yet; in-app sign-in hides it.
 *
 * Signed out, both bounce through /login (whose Supabase redirect URL is
 * already allow-listed) and come back here.
 */
export function appPairPage(): string {
  return SHELL('Sign in to the app', `
    <div class="logo">slashloop<span class="dot">/</span></div>
    <h1 id="title">Sign in to the iPhone app</h1>
    <p id="lead">Open the Slashloop app on your iPhone, tap <b>Scan QR code</b>, and point it at this code.</p>
    <div id="qr" style="display:grid;place-items:center;min-height:240px"></div>
    <p class="mono" id="meta"></p>
    <p class="err" id="err"></p>
    <details id="getApp" style="margin-top:8px">
      <summary style="cursor:pointer;font-size:14px;font-weight:600">No app yet? Get it on the App Store</summary>
      <div style="display:flex;align-items:center;gap:16px;margin-top:12px">
        <canvas id="storeQr"></canvas>
        <div>
          <p style="margin:0 0 10px">Scan with your iPhone camera to install Slashloop, then come back to this code.</p>
          <a href="${APP_STORE_URL}" target="_blank" rel="noopener noreferrer"><img src="https://slashloop.dev/app-store-badge.svg" alt="Download on the App Store" width="120" height="40"/></a>
        </div>
      </div>
    </details>
    <script type="importmap">
    {
      "imports": {
        "@supabase/supabase-js": "https://esm.sh/@supabase/supabase-js@2.110.7",
        "qrcode": "https://esm.sh/qrcode@1.5.4"
      }
    }
    </script>
    <script type="module">
      import { createClient } from '@supabase/supabase-js';
      import QRCode from 'qrcode';

      const supabase = createClient(${JSON.stringify(SU)}, ${JSON.stringify(ANON)});
      const params = new URLSearchParams(location.search);
      const appMode = params.get('mode') === 'app';
      const challenge = params.get('challenge') || '';
      const errEl = document.getElementById('err');
      const metaEl = document.getElementById('meta');
      const qrEl = document.getElementById('qr');

      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        const back = '/login?redirect=' + encodeURIComponent(location.pathname + location.search);
        // The app's "Continue with Google" skips the provider picker; the
        // OAuth return lands on /login (already allow-listed), which then
        // bounces back here signed in.
        const provider = params.get('provider');
        if (provider === 'google' || provider === 'github') {
          const { error } = await supabase.auth.signInWithOAuth({ provider, options: { redirectTo: location.origin + back } });
          if (error) location.replace(back);
        } else {
          location.replace(back);
        }
      } else if (appMode) {
        document.getElementById('title').textContent = 'Opening the app…';
        document.getElementById('lead').textContent = 'Signed in as ' + (session.user.email || 'you') + '. Handing you back to Slashloop.';
        qrEl.style.display = 'none';
        document.getElementById('getApp').style.display = 'none';
        if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
          errEl.textContent = 'Start the sign-in from the Slashloop app.';
        } else {
          const data = await mint({ challenge });
          if (data) location.href = data.link;
        }
      } else {
        QRCode.toCanvas(document.getElementById('storeQr'), ${JSON.stringify(APP_STORE_URL)}, { width: 96, margin: 1, errorCorrectionLevel: 'M' });
        await showQr();
      }

      async function mint(body) {
        const { data: { session } } = await supabase.auth.getSession();
        try {
          const res = await fetch('/api/app/pair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (session && session.access_token) },
            body: JSON.stringify(body),
          });
          const data = await res.json().catch(function () { return {}; });
          if (res.ok && data && data.code) return data;
          errEl.textContent = (data && (data.message || data.error)) || 'Could not create a sign-in code.';
        } catch (e) {
          errEl.textContent = 'Could not create a sign-in code. Check your connection and reload.';
        }
        return null;
      }

      async function showQr() {
        const data = await mint({});
        if (!data) return;
        errEl.textContent = '';
        qrEl.innerHTML = '';
        const canvas = document.createElement('canvas');
        qrEl.appendChild(canvas);
        await QRCode.toCanvas(canvas, data.link, { width: 240, margin: 1, errorCorrectionLevel: 'M' });
        const email = session.user.email || '';
        const tick = () => {
          const left = data.expiresAt - Math.floor(Date.now() / 1000);
          metaEl.textContent = (email ? email + ' · ' : '') + 'new code in ' + Math.max(0, left - 15) + 's';
        };
        tick();
        const timer = setInterval(tick, 1000);
        // Re-mint before the 2-minute expiry so the code on screen always works.
        setTimeout(() => { clearInterval(timer); showQr(); }, Math.max(5, data.expiresAt - Math.floor(Date.now() / 1000) - 15) * 1000);
      }
    </script>
  `);
}
