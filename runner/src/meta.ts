// Publishing to the Facebook Page and the Instagram Professional account through the Meta Graph API.
// Uses the Page token (META_PAGE_ACCESS_TOKEN, never expires: it comes from the system user token).
// Instagram fetches images from a public URL. We get one by uploading the image to the Page as an
// UNPUBLISHED photo (never shown on the Page) and passing its CDN link; the staged photo is deleted afterwards.
// Instagram videos (Reels) are uploaded directly with the resumable upload, so no public link is needed.
import { required } from './env.js';

const VERSION = 'v21.0';
const GRAPH = `https://graph.facebook.com/${VERSION}`;
const GRAPH_VIDEO = `https://graph-video.facebook.com/${VERSION}`;
const token = () => required('META_PAGE_ACCESS_TOKEN');
const pageId = () => required('META_PAGE_ID');
const igId = () => required('META_IG_USER_ID');

export interface Media { name: string; mime: string; data: Buffer }
export interface Published { id: string; url: string }

const trace = process.env.META_TRACE === '1';
/**
 * One Graph API call. Meta sometimes hangs on a call, so each has a timeout. Reads and steps that create
 * nothing visible (hidden photos, Instagram containers) are retried up to 3 times (`retry`); calls that
 * make a post appear are never retried, so a slow reply can't lead to a duplicate post.
 */
async function graph<T = any>(method: string, url: string, body?: URLSearchParams | FormData, opts: { retry?: boolean; timeoutMs?: number } = {}): Promise<T> {
  const full = url.startsWith('http') ? url : `${GRAPH}${url}`;
  const label = `${method} ${full.replace(GRAPH, '').split('?')[0]}`;
  const sep = full.includes('?') ? '&' : '?';
  const tries = (opts.retry ?? (method === 'GET' || method === 'DELETE')) ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    const t0 = Date.now();
    if (trace) console.log(`  → ${label}${attempt > 1 ? ` (try ${attempt})` : ''}`);
    let json: any;
    let transient = false;
    try {
      const res = await fetch(method === 'GET' || method === 'DELETE' ? `${full}${sep}access_token=${encodeURIComponent(token())}` : full, {
        method,
        body: body ?? undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      });
      json = await res.json().catch(() => ({ error: { message: `HTTP ${res.status}` } }));
      transient = res.status >= 500 || json.error?.is_transient === true;
      if (trace) console.log(`    ${res.status} in ${Date.now() - t0} ms`);
    } catch (e) {
      json = { error: { message: (e as Error).name === 'TimeoutError' ? 'Meta did not answer in time' : (e as Error).message } };
      transient = true;
    }
    if (!json.error) return json as T;
    if (transient && attempt < tries) { await sleep(5000 * attempt); continue; }
    throw new Error(`Meta ${label}: ${json.error.message}${json.error.error_user_msg ? ` (${json.error.error_user_msg})` : ''}`);
  }
}
const form = (fields: Record<string, string>) => new URLSearchParams({ ...fields, access_token: token() });
function multipart(fields: Record<string, string>, file?: Media) {
  const f = new FormData();
  for (const [k, v] of Object.entries({ ...fields, access_token: token() })) f.append(k, v);
  if (file) f.append('source', new Blob([new Uint8Array(file.data)], { type: file.mime }), file.name);
  return f;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const absolute = (u: string) => (u?.startsWith('http') ? u : `https://www.facebook.com${u ?? ''}`);

// ---------------- Facebook Page ----------------
async function fbPermalink(id: string): Promise<string> {
  try { return absolute((await graph<any>('GET', `/${id}?fields=permalink_url`)).permalink_url); } catch { return `https://www.facebook.com/${id}`; }
}

export async function facebookText(message: string, link?: string): Promise<Published> {
  const r = await graph<{ id: string }>('POST', `/${pageId()}/feed`, form({ message, ...(link ? { link } : {}) }));
  return { id: r.id, url: await fbPermalink(r.id) };
}

export async function facebookPhoto(message: string, image: Media): Promise<Published> {
  const r = await graph<{ id: string; post_id: string }>('POST', `/${pageId()}/photos`, multipart({ caption: message, published: 'true' }, image));
  const id = r.post_id ?? r.id;
  return { id, url: await fbPermalink(id) };
}

/** Several photos in one post (Facebook's version of a carousel). */
export async function facebookAlbumPost(message: string, images: Media[]): Promise<Published> {
  const ids: string[] = [];
  for (const img of images) ids.push((await graph<{ id: string }>('POST', `/${pageId()}/photos`, multipart({ published: 'false' }, img), { retry: true })).id);
  const fields: Record<string, string> = { message };
  ids.forEach((id, i) => (fields[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })));
  const r = await graph<{ id: string }>('POST', `/${pageId()}/feed`, form(fields));
  return { id: r.id, url: await fbPermalink(r.id) };
}

export async function facebookVideo(description: string, video: Media): Promise<Published> {
  const r = await graph<{ id: string }>('POST', `${GRAPH_VIDEO}/${pageId()}/videos`, multipart({ description }, video), { timeoutMs: 600_000 });
  return { id: r.id, url: await fbPermalink(r.id) };
}

// ---------------- Instagram ----------------
/** Upload to the Page as an unpublished photo, return its public CDN link and id (to delete later). */
async function stageImage(image: Media): Promise<{ id: string; url: string }> {
  const r = await graph<{ id: string }>('POST', `/${pageId()}/photos`, multipart({ published: 'false' }, image), { retry: true });
  const info = await graph<{ images: { width: number; source: string }[] }>('GET', `/${r.id}?fields=images`);
  const best = info.images.sort((a, b) => b.width - a.width)[0];
  return { id: r.id, url: best.source };
}

async function waitForContainer(id: string, minutes = 10) {
  const until = Date.now() + minutes * 60_000;
  while (Date.now() < until) {
    const s = await graph<{ status_code: string; status?: string }>('GET', `/${id}?fields=status_code,status`);
    if (s.status_code === 'FINISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram could not process the media: ${s.status ?? s.status_code}`);
    await sleep(5000);
  }
  throw new Error('Instagram took too long to process the media');
}

async function igPublish(containerId: string): Promise<Published> {
  await waitForContainer(containerId);
  const r = await graph<{ id: string }>('POST', `/${igId()}/media_publish`, form({ creation_id: containerId }));
  let url = `https://www.instagram.com/`;
  try { url = (await graph<{ permalink: string }>('GET', `/${r.id}?fields=permalink`)).permalink; } catch { /* keep the fallback */ }
  return { id: r.id, url };
}

async function withStaged<T>(images: Media[], fn: (urls: string[]) => Promise<T>): Promise<T> {
  const staged: { id: string; url: string }[] = [];
  try {
    for (const img of images) staged.push(await stageImage(img));
    return await fn(staged.map((s) => s.url));
  } finally {
    for (const s of staged) await graph('DELETE', `/${s.id}`).catch(() => undefined); // tidy up the hidden photos
  }
}

export async function instagramImage(caption: string, image: Media): Promise<Published> {
  return withStaged([image], async ([url]) => {
    const c = await graph<{ id: string }>('POST', `/${igId()}/media`, form({ image_url: url, caption }), { retry: true });
    return igPublish(c.id);
  });
}

export async function instagramCarousel(caption: string, images: Media[]): Promise<Published> {
  if (images.length < 2) throw new Error('An Instagram carousel needs at least 2 images');
  return withStaged(images.slice(0, 10), async (urls) => {
    const children: string[] = [];
    for (const url of urls) children.push((await graph<{ id: string }>('POST', `/${igId()}/media`, form({ image_url: url, is_carousel_item: 'true' }), { retry: true })).id);
    for (const id of children) await waitForContainer(id);
    const c = await graph<{ id: string }>('POST', `/${igId()}/media`, form({ media_type: 'CAROUSEL', children: children.join(','), caption }), { retry: true });
    return igPublish(c.id);
  });
}

/** Reel via the resumable upload: the video bytes go straight to Instagram. */
export async function instagramReel(caption: string, video: Media): Promise<Published> {
  const c = await graph<{ id: string; uri: string }>('POST', `/${igId()}/media`, form({ media_type: 'REELS', upload_type: 'resumable', caption, share_to_feed: 'true' }), { retry: true });
  const res = await fetch(c.uri, {
    method: 'POST',
    headers: { Authorization: `OAuth ${token()}`, offset: '0', file_size: String(video.data.length) },
    body: new Uint8Array(video.data),
    signal: AbortSignal.timeout(600_000),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || body.success === false) throw new Error(`Instagram video upload failed: HTTP ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
  return igPublish(c.id);
}
