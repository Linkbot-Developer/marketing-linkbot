// Publishing to TikTok through the Content Posting API (https://developers.tiktok.com/doc/content-posting-api-get-started).
// The account is connected once on the server (renderer /oauth/tiktok, see renderer/src/tiktok-connect.ts), which saves
// data/tiktok-auth.json. The access token lasts 24 hours; it is renewed here with the refresh token (valid about a year).
// The video file is uploaded straight to TikTok (FILE_UPLOAD), so no public link is needed.
//   • direct: posts to the profile. Until TikTok audits the app, only SELF_ONLY (private) is allowed.
//   • draft:  sends the video to the account's TikTok inbox; someone opens the TikTok app and taps Post.
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { REPO_DIR, required } from './env.js';
import type { Media, Published } from './meta.js';

const API = 'https://open.tiktokapis.com/v2';
const AUTH_FILE = path.join(REPO_DIR, 'data', 'tiktok-auth.json');
interface Auth { open_id: string; display_name: string; scope: string; access_token: string; expires_at: number; refresh_token: string; refresh_expires_at: number }

function loadAuth(): Auth {
  if (!existsSync(AUTH_FILE)) throw new Error('TikTok isn\'t connected yet: open a connect link on the server (renderer /oauth/tiktok).');
  return JSON.parse(readFileSync(AUTH_FILE, 'utf8'));
}

async function accessToken(): Promise<string> {
  const a = loadAuth();
  if (a.expires_at - Date.now() > 10 * 60_000) return a.access_token;
  if (a.refresh_expires_at < Date.now()) throw new Error('The TikTok connection has expired: connect TikTok again on the server.');
  const r = await fetch(`${API}/oauth/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_key: required('TIKTOK_CLIENT_KEY'), client_secret: required('TIKTOK_CLIENT_SECRET'), grant_type: 'refresh_token', refresh_token: a.refresh_token }),
    signal: AbortSignal.timeout(30_000),
  });
  const t = (await r.json().catch(() => ({}))) as any;
  if (!t.access_token) throw new Error(`TikTok token renewal failed: ${t.error_description || t.error || `HTTP ${r.status}`}`);
  const now = Date.now();
  const next: Auth = { ...a, access_token: t.access_token, expires_at: now + Number(t.expires_in ?? 86400) * 1000,
    refresh_token: t.refresh_token ?? a.refresh_token, refresh_expires_at: t.refresh_expires_in ? now + Number(t.refresh_expires_in) * 1000 : a.refresh_expires_at };
  writeFileSync(AUTH_FILE, JSON.stringify(next, null, 2));
  try { chmodSync(AUTH_FILE, 0o600); } catch { /* Windows */ }
  return next.access_token;
}

async function api<T = any>(pathname: string, body: unknown): Promise<T> {
  const r = await fetch(`${API}${pathname}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const j = (await r.json().catch(() => ({ error: { code: `http_${r.status}`, message: '' } }))) as any;
  if (j.error?.code && j.error.code !== 'ok') throw new Error(`TikTok ${pathname}: ${j.error.code} ${j.error.message ?? ''}`.trim());
  return j.data as T;
}

/** The creator's posting options (required before each Direct Post). */
export async function creatorInfo() {
  return api<{ creator_nickname: string; creator_username: string; privacy_level_options: string[]; max_video_post_duration_sec: number }>('/post/publish/creator_info/query/', {});
}

async function upload(uploadUrl: string, video: Media) {
  const size = video.data.length;
  const chunk = size <= 64 * 1024 * 1024 ? size : 10 * 1024 * 1024;
  for (let start = 0; start < size; start += chunk) {
    const end = Math.min(start + chunk, size) - 1;
    // The last chunk takes the remainder (TikTok counts total_chunk_count = floor(size / chunk)).
    const last = start + 2 * chunk > size;
    const stop = last ? size - 1 : end;
    const r = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(stop - start + 1), 'Content-Range': `bytes ${start}-${stop}/${size}` },
      body: new Uint8Array(video.data.subarray(start, stop + 1)),
      signal: AbortSignal.timeout(300_000),
    });
    if (!r.ok) throw new Error(`TikTok upload failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    if (last) break;
  }
}
const sourceInfo = (video: Media) => {
  const size = video.data.length;
  const chunk = size <= 64 * 1024 * 1024 ? size : 10 * 1024 * 1024;
  return { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunk, total_chunk_count: Math.max(1, Math.floor(size / chunk)) };
};

async function waitFor(publishId: string, done: string[]): Promise<{ status: string; ids: string[] }> {
  const until = Date.now() + 10 * 60_000;
  while (Date.now() < until) {
    const s = await api<{ status: string; fail_reason?: string; publicaly_available_post_id?: (string | number)[] }>('/post/publish/status/fetch/', { publish_id: publishId });
    if (s.status === 'FAILED') throw new Error(`TikTok could not publish the video: ${s.fail_reason ?? 'unknown reason'}`);
    if (done.includes(s.status)) return { status: s.status, ids: (s.publicaly_available_post_id ?? []).map(String) };
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error('TikTok took too long to process the video');
}

/**
 * Direct Post. `privacy` must be one of the creator's privacy_level_options (SELF_ONLY until the app is audited).
 * `aigc` switches on TikTok's own "AI-generated" label (a platform label, not caption text).
 */
export async function postVideo(title: string, video: Media, opts: { privacy: string; aigc: boolean }): Promise<Published> {
  const info = await creatorInfo();
  if (!info.privacy_level_options.includes(opts.privacy)) {
    throw new Error(`TikTok doesn't allow privacy "${opts.privacy}" for this account yet (allowed: ${info.privacy_level_options.join(', ')}). Until the app is audited only SELF_ONLY works; set Settings tiktok.privacy.`);
  }
  const init = await api<{ publish_id: string; upload_url: string }>('/post/publish/video/init/', {
    post_info: {
      title: title.slice(0, 2200), privacy_level: opts.privacy,
      disable_comment: false, disable_duet: false, disable_stitch: false,
      brand_organic_toggle: true, // promoting our own business (TikTok's "Your brand" disclosure)
      is_aigc: opts.aigc,
    },
    source_info: sourceInfo(video),
  });
  await upload(init.upload_url, video);
  const s = await waitFor(init.publish_id, ['PUBLISH_COMPLETE']);
  const user = info.creator_username;
  const url = s.ids[0] && user ? `https://www.tiktok.com/@${user}/video/${s.ids[0]}` : `https://www.tiktok.com/@${user ?? ''} (${opts.privacy === 'SELF_ONLY' ? 'private post, visible only in the TikTok app' : 'processing'})`;
  return { id: s.ids[0] ?? init.publish_id, url };
}

/** Upload to the TikTok inbox as a draft: someone finishes posting in the TikTok app. */
export async function uploadDraft(video: Media): Promise<Published> {
  const init = await api<{ publish_id: string; upload_url: string }>('/post/publish/inbox/video/init/', { source_info: sourceInfo(video) });
  await upload(init.upload_url, video);
  await waitFor(init.publish_id, ['SEND_TO_USER_INBOX', 'PUBLISH_COMPLETE']);
  return { id: init.publish_id, url: 'TikTok inbox (open the TikTok app to post it)' };
}
