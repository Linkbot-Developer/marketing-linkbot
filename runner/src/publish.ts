// W8 - Publish. Started by n8n (renderer POST /jobs/publish) when an approved post is due.
//   npm run publish                    → publish every approved post whose time has come (Facebook, Instagram, TikTok)
//   npm run publish -- --dry           → only list what would be published
//   npm run publish -- --test W49-IG-01 → publish that post's media NOW to the (test) accounts, write nothing back.
//                                         If the post isn't approved, its caption is replaced by a "test post" line.
// Rules (docs/marketing-system-spec.md):
//   • Only `approved` / `scheduled` posts are ever published. Nothing else, never as a fallback.
//   • Settings `pause_publishing` = true stops everything.
//   • Settings `publish_platforms` (default ["facebook","instagram"]) lists the platforms that are connected.
//     Approved posts for other platforms are left alone, to be posted by hand for now.
//   • A post that missed its time by more than `publish_grace_hours` (default 6) is skipped, never posted late.
//   • A failed publish is retried on the next runs, 3 tries in all, then marked `failed`. Every outcome is posted to the alerts group.
import { downloadAttachment, readSettings, searchRecords, sendAlert, updateRecord, type BaseRecord } from './lark.js';
import { required } from './env.js';
import * as meta from './meta.js';
import * as tiktok from './tiktok.js';

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const testId = args.includes('--test') ? args[args.indexOf('--test') + 1] : undefined;
const TEST_CAPTION = 'Test post from the Linkbot marketing automation (publishing check). Please ignore.';
const MAX_TRIES = 3;

const table = required('LARK_TABLE_CONTENT_ID');
const settings = await readSettings();
const platforms: string[] = Array.isArray(settings.publish_platforms) ? settings.publish_platforms : ['facebook', 'instagram'];
// TikTok options (Settings tiktok): mode direct|draft, privacy (SELF_ONLY until the app is audited), ai_label = TikTok's own AI-generated switch.
const tt = { mode: 'direct', privacy: 'SELF_ONLY', ai_label: true, ...(typeof settings.tiktok === 'object' && settings.tiktok ? settings.tiktok : {}) };
const graceMs = Number(settings.publish_grace_hours ?? 6) * 3600e3;
const sgt = (ms: number) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Singapore', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const str = (v: unknown) => (v == null ? '' : String(v)).trim();

/** The caption as it goes out: approved copy, the link (Facebook only: links aren't clickable on Instagram), then hashtags. No AI note is ever added to the caption (decided 4 Dec 2026). */
export function composeCaption(f: Record<string, any>, platform: string): string {
  const caption = str(f.caption);
  const parts = [caption];
  const link = str(f.cta_link);
  if (platform === 'facebook' && link && !caption.includes(link)) parts.push(link);
  const tags = str(f.hashtags);
  if (tags && !tags.split(/\s+/).every((t) => caption.includes(t))) parts.push(tags);
  return parts.filter(Boolean).join('\n\n');
}

async function mediaOf(f: Record<string, any>) {
  const files: { file_token: string; name: string; type: string }[] = Array.isArray(f.preview) ? f.preview : [];
  const load = async (x: { file_token: string; name: string; type: string }): Promise<meta.Media> => ({ name: x.name, mime: x.type, data: await downloadAttachment(x.file_token) });
  const images = files.filter((x) => x.type?.startsWith('image/')).sort((a, b) => a.name.localeCompare(b.name));
  const video = files.find((x) => x.type === 'video/mp4');
  return {
    images: async () => Promise.all(images.map(load)),
    image: async () => { if (!images[0]) throw new Error('The post has no image in its preview'); return load(images[0]); },
    video: async () => { if (!video) throw new Error('The post has no video in its preview'); return load(video); },
  };
}

async function publishOne(f: Record<string, any>, caption: string): Promise<meta.Published> {
  const platform = str(f.platform), format = str(f.format);
  const m = await mediaOf(f);
  if (platform === 'facebook') {
    if (format === 'text') return meta.facebookText(caption);
    if (format === 'image') return meta.facebookPhoto(caption, await m.image());
    if (format === 'carousel') return meta.facebookAlbumPost(caption, await m.images());
    if (format === 'reel' || format === 'short_video') return meta.facebookVideo(caption, await m.video());
  }
  if (platform === 'instagram') {
    if (format === 'image') return meta.instagramImage(caption, await m.image());
    if (format === 'carousel') return meta.instagramCarousel(caption, await m.images());
    if (format === 'reel' || format === 'short_video') return meta.instagramReel(caption, await m.video());
  }
  if (platform === 'tiktok' && (format === 'short_video' || format === 'reel')) {
    const video = await m.video();
    return tt.mode === 'draft' ? tiktok.uploadDraft(video) : tiktok.postVideo(caption, video, { privacy: String(tt.privacy), aigc: tt.ai_label !== false });
  }
  throw new Error(`Publishing a ${platform} ${format} isn't supported yet. Post it by hand.`);
}

// ---------------- test mode ----------------
if (testId) {
  const [rec] = await searchRecords(table, [{ field_name: 'post_id', operator: 'is', value: [testId] }]);
  if (!rec) throw new Error(`No post ${testId}`);
  const approved = ['approved', 'scheduled', 'published'].includes(str(rec.fields.status));
  const caption = approved ? composeCaption(rec.fields, str(rec.fields.platform)) : TEST_CAPTION;
  console.log(`TEST ${testId} (${rec.fields.platform} ${rec.fields.format}, status ${rec.fields.status})${approved ? '' : ' → caption replaced by the test line'}`);
  const r = await publishOne(rec.fields, caption);
  console.log(`  ✓ published: ${r.url} (id ${r.id}). Nothing written back to Lark Base.`);
  process.exit(0);
}

// ---------------- normal run ----------------
if (settings.pause_publishing === true || settings.pause_publishing === 'true') {
  console.log('Publishing is paused (Settings pause_publishing). Nothing published.');
  process.exit(0);
}

const records: BaseRecord[] = [];
for (const status of ['approved', 'scheduled']) records.push(...await searchRecords(table, [{ field_name: 'status', operator: 'is', value: [status] }]));
const now = Date.now();
const due = records
  .filter((r) => platforms.includes(str(r.fields.platform)) && r.fields.scheduled_at && Number(r.fields.scheduled_at) <= now && !str(r.fields.platform_post_id))
  .sort((a, b) => Number(a.fields.scheduled_at) - Number(b.fields.scheduled_at));
console.log(`${due.length} post(s) due on ${platforms.join(', ')}${dry ? ' (dry run)' : ''}`);

let failures = 0;
for (const rec of due) {
  const f = rec.fields;
  const postId = str(f.post_id), platform = str(f.platform), when = Number(f.scheduled_at);
  const label = `${postId} (${platform} ${f.format}, due ${sgt(when)})`;
  if (now - when > graceMs) {
    console.log(`  ⏭ ${label}: missed its time by more than ${graceMs / 3600e3} h, skipped`);
    if (!dry) {
      await updateRecord(table, rec.id, { status: 'skipped', error: `Skipped: not published within ${graceMs / 3600e3} h of its time (${sgt(when)}).` });
      await sendAlert(`⏭ ${postId} was skipped: it wasn't published within ${graceMs / 3600e3} hours of its time (${sgt(when)} SGT), so it won't go out late.`);
    }
    continue;
  }
  if (dry) { console.log(`  would publish ${label}`); continue; }
  const tries = Number(str(f.error).match(/^Publish failed \(try (\d)/)?.[1] ?? 0) + 1;
  try {
    const r = await publishOne(f, composeCaption(f, platform));
    await updateRecord(table, rec.id, { status: 'published', platform_post_id: r.id, published_at: Date.now(), error: '' });
    console.log(`  ✓ ${label}: ${r.url}`);
    await sendAlert(`✅ ${postId} is live on ${({ facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok' } as Record<string, string>)[platform] ?? platform}: ${r.url}`);
  } catch (e) {
    failures++;
    const msg = (e as Error).message.slice(0, 900);
    const last = tries >= MAX_TRIES;
    console.log(`  ✗ ${label} (try ${tries}/${MAX_TRIES}): ${msg}`);
    await updateRecord(table, rec.id, last ? { status: 'failed', error: `Publish failed after ${MAX_TRIES} tries: ${msg}` } : { error: `Publish failed (try ${tries}/${MAX_TRIES}): ${msg}` });
    await sendAlert(last
      ? `❌ ${postId} could not be published on ${platform} after ${MAX_TRIES} tries, so it's marked failed. ${msg}`
      : `⚠️ ${postId} could not be published on ${platform} (try ${tries}/${MAX_TRIES}); it will be retried in about 15 minutes. ${msg}`);
  }
}
process.exit(failures && failures === due.length ? 1 : 0);
