// TikTok Login Kit: the one-time "Connect TikTok" flow on renderer.linkbot.sg.
//   POST /oauth/tiktok/invite   (Bearer auth) → { url }  a one-time connect page link, valid 30 minutes
//   GET  /oauth/tiktok?invite=… (public)      → the connect page with a "Continue with TikTok" button
//   GET  /oauth/tiktok/callback (public)      → TikTok sends the person back here; we swap the code for tokens,
//                                                save them in data/tiktok-auth.json (chmod 600) and show the connected account
//   GET  /oauth/tiktok/status   (Bearer auth) → which account is connected and when its tokens expire (no secrets)
// Only someone holding a fresh invite can start a connection, so a stranger can't swap in their own TikTok account.
// The runner (src/tiktok.ts) reads the same file and renews the 24-hour access token with the refresh token.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { REPO_DIR, env } from './config.js';

export const TIKTOK_AUTH_FILE = path.join(REPO_DIR, 'data', 'tiktok-auth.json');
const PUBLIC_URL = (env.RENDERER_PUBLIC_URL || 'https://renderer.linkbot.sg').replace(/\/$/, '');
const REDIRECT = `${PUBLIC_URL}/oauth/tiktok/callback`;
const SCOPES = 'user.info.basic,video.upload,video.publish';
const invites = new Map<string, number>(); // invite → expiry
const states = new Map<string, number>(); // OAuth state → expiry

const clientKey = () => env.TIKTOK_CLIENT_KEY ?? '';
const clientSecret = () => env.TIKTOK_CLIENT_SECRET ?? '';
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const tidy = (m: Map<string, number>) => { for (const [k, exp] of m) if (exp < Date.now()) m.delete(k); };

function page(res: ServerResponse, status: number, title: string, body: string) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end(`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Linkbot Marketing</title>
<style>
  body{margin:0;font-family:Inter,Arial,Helvetica,sans-serif;background:#F4F6F9;color:#172B4D}
  header{background:#172B4D;color:#fff;padding:18px 24px;font-weight:700;font-size:18px}
  main{max-width:560px;margin:40px auto;padding:0 16px}
  .card{background:#fff;border-radius:12px;padding:28px;box-shadow:0 1px 3px rgba(23,43,77,.12)}
  h1{font-size:22px;margin:0 0 12px} p,li{line-height:1.55} ul{padding-left:20px}
  .btn{display:inline-block;background:#12488B;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px;margin-top:8px}
  .who{display:flex;align-items:center;gap:14px;margin:16px 0} .who img{width:56px;height:56px;border-radius:50%}
  .muted{color:#5E6C84;font-size:14px}
</style></head><body><header>Linkbot Marketing</header><main><div class="card">${body}</div></main></body></html>`);
}

/** POST /oauth/tiktok/invite (authorised): a one-time link to the connect page. */
export function createInvite(): { url: string; expiresInMinutes: number } {
  tidy(invites);
  const invite = randomBytes(24).toString('base64url');
  invites.set(invite, Date.now() + 30 * 60_000);
  return { url: `${PUBLIC_URL}/oauth/tiktok?invite=${invite}`, expiresInMinutes: 30 };
}

/** GET /oauth/tiktok?invite=… : the connect page. */
export function connectPage(res: ServerResponse, invite: string | null) {
  tidy(invites);
  if (!invite || !invites.has(invite)) {
    return page(res, 403, 'Link expired', '<h1>This link has expired</h1><p>Ask for a new connect link. Each link works once, for 30 minutes.</p>');
  }
  if (!clientKey() || !clientSecret()) return page(res, 500, 'Not set up', '<h1>TikTok isn\'t set up on the server</h1><p>TIKTOK_CLIENT_KEY or TIKTOK_CLIENT_SECRET is missing in the server .env.</p>');
  invites.delete(invite);
  tidy(states);
  const state = randomBytes(24).toString('base64url');
  states.set(state, Date.now() + 15 * 60_000);
  const authorize = `https://www.tiktok.com/v2/auth/authorize/?${new URLSearchParams({ client_key: clientKey(), scope: SCOPES, response_type: 'code', redirect_uri: REDIRECT, state })}`;
  page(res, 200, 'Connect TikTok', `<h1>Connect Linkbot's TikTok account</h1>
<p>This lets Linkbot Marketing publish the videos our marketing team has <strong>approved</strong> to our TikTok account, at their scheduled time.</p>
<ul>
  <li><strong>Your basic profile</strong> (user.info.basic): to show which account is connected.</li>
  <li><strong>Post videos</strong> (video.publish): to post approved videos, with the privacy setting the team chose and TikTok's AI-generated content label.</li>
  <li><strong>Upload drafts</strong> (video.upload): to send a video to the account's TikTok inbox, for the team to post by hand.</li>
</ul>
<a class="btn" href="${esc(authorize)}">Continue with TikTok</a>
<p class="muted">You can disconnect at any time in the TikTok app: Settings and privacy → Security → Manage app permissions.</p>`);
}

async function tiktokJson(url: string, init: RequestInit) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  return (await r.json().catch(() => ({}))) as any;
}

/** GET /oauth/tiktok/callback : swap the code for tokens, save them, show the connected account. */
export async function callback(res: ServerResponse, q: URLSearchParams) {
  tidy(states);
  const state = q.get('state') ?? '';
  if (q.get('error')) return page(res, 400, 'Not connected', `<h1>TikTok wasn't connected</h1><p>${esc(q.get('error_description') || q.get('error'))}</p>`);
  if (!states.has(state)) return page(res, 403, 'Link expired', '<h1>This sign-in has expired</h1><p>Ask for a new connect link and try again.</p>');
  states.delete(state);
  const tok = await tiktokJson('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_key: clientKey(), client_secret: clientSecret(), code: q.get('code') ?? '', grant_type: 'authorization_code', redirect_uri: REDIRECT }),
  });
  if (!tok.access_token) return page(res, 502, 'Not connected', `<h1>TikTok didn't accept the sign-in</h1><p>${esc(tok.error_description || tok.error || 'No token returned')}</p>`);
  const info = await tiktokJson('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url', { headers: { Authorization: `Bearer ${tok.access_token}` } });
  const user = info.data?.user ?? {};
  const now = Date.now();
  mkdirSync(path.dirname(TIKTOK_AUTH_FILE), { recursive: true });
  writeFileSync(TIKTOK_AUTH_FILE, JSON.stringify({
    open_id: tok.open_id, display_name: user.display_name ?? '', scope: tok.scope,
    access_token: tok.access_token, expires_at: now + Number(tok.expires_in ?? 86400) * 1000,
    refresh_token: tok.refresh_token, refresh_expires_at: now + Number(tok.refresh_expires_in ?? 31536000) * 1000,
    connected_at: new Date(now).toISOString(),
  }, null, 2));
  try { chmodSync(TIKTOK_AUTH_FILE, 0o600); } catch { /* Windows */ }
  console.log(`TikTok connected: ${user.display_name ?? tok.open_id}`);
  page(res, 200, 'TikTok connected', `<h1>TikTok is connected</h1>
<div class="who">${user.avatar_url ? `<img src="${esc(user.avatar_url)}" alt="">` : ''}<div><strong>${esc(user.display_name || 'TikTok account')}</strong><div class="muted">Permissions: ${esc(tok.scope)}</div></div></div>
<p>Approved TikTok videos will now be posted to this account at their scheduled time. You can close this page.</p>`);
}

/** GET /oauth/tiktok/status (authorised): no tokens, only who is connected and until when. */
export function status() {
  if (!existsSync(TIKTOK_AUTH_FILE)) return { connected: false };
  const a = JSON.parse(readFileSync(TIKTOK_AUTH_FILE, 'utf8'));
  return { connected: true, display_name: a.display_name, scope: a.scope, connected_at: a.connected_at, access_expires_at: new Date(a.expires_at).toISOString(), refresh_expires_at: new Date(a.refresh_expires_at).toISOString() };
}
