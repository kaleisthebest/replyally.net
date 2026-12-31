// OAuth 2.0 flow for connecting hello@replyally.net's Google account.
// GET /oauth/google/start  -> redirects to Google consent screen
// GET /oauth/google/callback -> exchanges code for tokens, shows them to the user
//
// Scopes requested:
//   business.manage  -> GBP reviews (GOOGLE_REFRESH_TOKEN)
//   gmail.send       -> send approval/notice emails from hello@ (GMAIL_REFRESH_TOKEN)
//
// The refresh token is displayed in the browser for the user to copy into Cloudflare
// Worker secrets. Claude never sees the token value.

const SCOPES = [
  "https://www.googleapis.com/auth/business.manage",
  "https://www.googleapis.com/auth/gmail.send",
].join(" ");

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

export function oauthStart(env, requestUrl) {
  const { GOOGLE_CLIENT_ID } = env;
  if (!GOOGLE_CLIENT_ID) {
    return new Response("GOOGLE_CLIENT_ID not set", { status: 500 });
  }
  const redirectUri = `${new URL(requestUrl).origin}/oauth/google/callback`;
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
    // hint to the right account
    login_hint: "hello@replyally.net",
  });
  return Response.redirect(`${AUTH_URL}?${params}`, 302);
}

export async function oauthCallback(env, requestUrl) {
  const url = new URL(requestUrl);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  if (error) {
    return htmlPage("OAuth Error", `
      <div class="card">
        <h1>Google sign-in was canceled or failed</h1>
        <p>Error: <code>${esc(error)}</code></p>
        <p><a href="/oauth/google/start">Try again</a></p>
      </div>
    `);
  }

  if (!code) {
    return htmlPage("Missing Code", `
      <div class="card">
        <h1>No authorization code received</h1>
        <p><a href="/oauth/google/start">Try again</a></p>
      </div>
    `);
  }

  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return htmlPage("Config Error", `
      <div class="card"><h1>GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET not set.</h1></div>
    `);
  }

  const redirectUri = `${url.origin}/oauth/google/callback`;

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });

  const body = await res.json().catch(() => ({}));

  if (!res.ok || !body.access_token) {
    const msg = body.error_description || body.error || `HTTP ${res.status}`;
    return htmlPage("Token Error", `
      <div class="card">
        <h1>Could not exchange code for tokens</h1>
        <p>${esc(msg)}</p>
        <p><a href="/oauth/google/start">Try again</a></p>
      </div>
    `);
  }

  if (!body.refresh_token) {
    return htmlPage("No Refresh Token", `
      <div class="card">
        <h1>No refresh token received</h1>
        <p>Google only sends the refresh token the first time you authorize, or when you use <code>prompt=consent</code>.
           If you've authorized before, try revoking access at
           <a href="https://myaccount.google.com/permissions" target="_blank">myaccount.google.com/permissions</a>,
           then <a href="/oauth/google/start">try again</a>.</p>
      </div>
    `);
  }

  // Show the refresh token to the user. They copy it into Cloudflare secrets.
  // The token is never logged, never stored in D1, never sent anywhere else.
  return htmlPage("Connected!", `
    <div class="card">
      <h1>✅ Google account connected</h1>
      <p>Scopes granted: <code>business.manage</code>, <code>gmail.send</code></p>

      <h2>Copy this refresh token into Cloudflare</h2>
      <p>Go to <strong>Workers &amp; Pages → replyally-engine → Settings → Variables and Secrets</strong> and add these two secrets with the same value:</p>

      <div class="token-box">
        <code id="token">${esc(body.refresh_token)}</code>
        <button onclick="navigator.clipboard.writeText(document.getElementById('token').textContent).then(()=>this.textContent='Copied!')">Copy</button>
      </div>

      <table>
        <tr><td><strong>GOOGLE_REFRESH_TOKEN</strong></td><td>Paste the token above</td></tr>
        <tr><td><strong>GMAIL_REFRESH_TOKEN</strong></td><td>Paste the same token</td></tr>
      </table>

      <p class="note">Both use the same token because both scopes were granted together.
         Once saved, the engine can read reviews and send emails from hello@replyally.net.</p>
      <p class="note">⚠️ Do not share this token. Close this page when you're done.</p>
    </div>
  `);
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function htmlPage(title, body) {
  return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} – Reply Ally</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1rem; }
    .card { background: #1e293b; border-radius: 12px; padding: 2rem; max-width: 600px; width: 100%; }
    h1 { font-size: 1.5rem; margin-bottom: 1rem; }
    h2 { font-size: 1.1rem; margin: 1.5rem 0 0.5rem; color: #94a3b8; }
    p { margin: 0.5rem 0; line-height: 1.5; }
    code { background: #334155; padding: 2px 6px; border-radius: 4px; font-size: 0.9em; }
    a { color: #60a5fa; }
    table { margin: 1rem 0; border-collapse: collapse; width: 100%; }
    td { padding: 0.5rem; border: 1px solid #334155; }
    .token-box { background: #334155; border-radius: 8px; padding: 1rem; margin: 1rem 0; display: flex; gap: 0.5rem; align-items: center; }
    .token-box code { background: none; word-break: break-all; flex: 1; font-size: 0.85em; }
    .token-box button { background: #3b82f6; color: white; border: none; padding: 0.5rem 1rem; border-radius: 6px; cursor: pointer; white-space: nowrap; }
    .token-box button:hover { background: #2563eb; }
    .note { color: #94a3b8; font-size: 0.9em; }
  </style>
</head>
<body>${body}</body>
</html>`, {
    status: 200,
    headers: { "content-type": "text/html;charset=UTF-8", "cache-control": "no-store" },
  });
}
