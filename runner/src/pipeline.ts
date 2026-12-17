// One post through the generation loop (spec W2 + W3):
//   Copywriter → Brand Checker → Renderer → Visual QC → (retry with feedback, up to max attempts) → write back to Lark Base.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CopywriterOut, BrandCheckOut, VisualQcOut, prompts, promptVersion, type RenderSpec } from './agents.js';
import { generateJson, QuotaExhaustedError, type AiImage } from './ai.js';
import { env, required, RUNNER_DIR } from './env.js';
import { addFailureHistory, updateRecord, uploadAttachment, type BaseRecord } from './lark.js';
import { fetchFrom, postJson } from './net.js';

const RENDERER = (env.RENDERER_URL ?? 'http://localhost:8787').replace(/\/$/, '');
const rHeaders: Record<string, string> = { 'Content-Type': 'application/json', ...(env.RENDERER_API_KEY ? { Authorization: `Bearer ${env.RENDERER_API_KEY}` } : {}) };

/** `reasons` is filled with one plain-language line per failed try, for the alert and Lark Base. */
export interface RunOptions { dry: boolean; maxAttempts: number; log: (msg: string) => void; reasons?: string[] }
interface RenderedFile { name: string; mime: string; data: Buffer }

const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : undefined);

/**
 * Deterministic guard for CLAUDE.md §6 "words to avoid" and §4 rules. Runs before the AI brand check,
 * because AI checkers occasionally miss these, and they must never reach the approver.
 */
const BANNED: [RegExp, string][] = [
  [/\binstant(ly)?\b/i, 'avoid "instant/instantly" (use "automatically")'],
  [/\bguarantee(d|s)?\b/i, 'no guarantees'],
  [/\bzero[- ]effort\b|\beffortless(ly)?\b/i, 'no "zero effort/effortless"'],
  [/100%\s*error[- ]free/i, 'no "100% error-free"'],
  [/\brevolutionar(y|ise)\b/i, 'no "revolutionary"'],
  [/\bbest in (the )?industry\b/i, 'no "best in the industry"'],
  [/\breplace(s|d)?\s+(your\s+)?(staff|employees|team|people|workers)\b|\bfully replaces\b/i, 'never say AI/automation replaces people'],
  [/\$\s?\d|\bS\$\s?\d|\bSGD\s?\d|\bper month\b/i, 'no prices'],
  [/\b(optimiz|organiz|customiz|analyz|prioritiz|centraliz|utiliz)(e|es|ed|ing|ation)\b|\bcolor\b|\bcenter\b/i, 'use British spelling'],
];
export function bannedPhrases(texts: string[]): string[] {
  const all = texts.join('\n');
  return BANNED.filter(([re]) => re.test(all)).map(([re, why]) => `"${all.match(re)![0]}": ${why}`);
}

function textsOf(copy: { hook: string; caption: string; render: RenderSpec }): string[] {
  const r = copy.render as any;
  const parts = [copy.hook, copy.caption, r.headline, r.sub, r.button];
  for (const s of r.slides ?? []) parts.push(s.heading, s.body, s.button);
  for (const s of r.scenes ?? []) parts.push(s.text, s.vo, s.title, s.button, ...(s.steps ?? []), s.notification?.text);
  return parts.filter(Boolean);
}
const RENDER_TRIES = 3;
const RENDER_TIMEOUT_MS = 20 * 60_000; // videos are slow on the 1 vCPU server

/** Add the visual QC's fixes to every AI image brief in the spec (layout-only issues need a rewrite instead). */
function withImageFixes(spec: RenderSpec, fixes: string): RenderSpec {
  const add = (p?: string) => (p ? `${p} Important: ${fixes}`.slice(0, 1800) : p);
  switch (spec.kind) {
    case 'image': case 'story': return { ...spec, image_prompt: add(spec.image_prompt) };
    case 'reel': return { ...spec, scenes: spec.scenes.map((s) => (s.type === 'photo' ? { ...s, image_prompt: add(s.image_prompt)! } : s)) };
    case 'carousel': return { ...spec, slides: spec.slides.map((s) => ({ ...s, image_prompt: add(s.image_prompt) })) };
    default: return spec;
  }
}

function planFromRecord(f: Record<string, any>) {
  const when = f.scheduled_at ? new Date(f.scheduled_at) : new Date();
  const week = String(f.post_id ?? '').match(/^W(\d{1,2})/)?.[1];
  return {
    id: f.post_id,
    platform: f.platform,
    publish_at: iso(f.scheduled_at),
    pillar: f.pillar,
    segment: f.segment,
    format: f.format,
    topic: f.topic,
    // The Planner writes "Angle: … · CTA: …" into hook; older hand-written rows hold a hook idea.
    angle: f.hook ? (String(f.hook).startsWith('Angle:') ? String(f.hook).split(' · CTA:')[0].replace(/^Angle:\s*/, '') : `Planned hook idea: ${f.hook}`) : undefined,
    cta: String(f.hook ?? '').match(/CTA:\s*(.+)$/)?.[1]?.trim()
      ?? 'Choose the approved CTA from CLAUDE.md §4 that best fits this pillar (Engage posts: engagement prompt plus a soft CTA).',
    utm_campaign: week ? `${when.getFullYear()}-w${week.padStart(2, '0')}` : `${when.getFullYear()}-posts`,
    approved_proof: [] as string[],
  };
}

/**
 * Carousel numbering: badges only on point slides, numbered 1..n in order. A number the model
 * wrote into the heading ("1. Data copy-pasting") is removed, so it never appears twice.
 */
export function normaliseSlides<T extends { kind: string; heading: string; number?: number }>(slides: T[]): T[] {
  let n = 0;
  return slides.map((s) => {
    const heading = s.heading.replace(/^\s*\d{1,2}\s*[.)\-:]\s*/, '');
    if (s.kind !== 'point') return { ...s, heading, number: undefined };
    n++;
    return { ...s, heading, number: n };
  });
}

/** Map the Copywriter's render spec onto the renderer's API. */
function toRenderRequest(postId: string, spec: RenderSpec): { endpoint: string; body: Record<string, unknown> } | null {
  const image = (p?: string) => (p ? { image: { prompt: p } } : {});
  switch (spec.kind) {
    case 'none': return null;
    case 'image': return { endpoint: '/render/image', body: { postId, headline: spec.headline, sub: spec.sub, tag: spec.tag, ...image(spec.image_prompt) } };
    case 'carousel': return { endpoint: '/render/carousel', body: { postId, slides: normaliseSlides(spec.slides).map(({ image_prompt, ...s }) => ({ ...s, ...image(s.kind !== 'point' ? image_prompt : undefined) })) } };
    case 'story': return { endpoint: '/render/story', body: { postId, headline: spec.headline, sub: spec.sub, tag: spec.tag, button: spec.button, ...image(spec.image_prompt) } };
    case 'reel': return {
      endpoint: '/render/reel',
      body: {
        postId, maxSeconds: 40,
        scenes: spec.scenes.map((s) => (s.type === 'photo'
          ? { type: 'photo', text: s.text, vo: s.vo, motion: s.motion ?? 'push-in', image: { prompt: s.image_prompt } }
          : s)),
      },
    };
  }
}

async function render(postId: string, spec: RenderSpec): Promise<RenderedFile[]> {
  const req = toRenderRequest(postId, spec);
  if (!req) return [];
  const { status, json } = await postJson(`Renderer ${req.endpoint}`, `${RENDERER}${req.endpoint}`, req.body, rHeaders, RENDER_TIMEOUT_MS);
  if (status < 200 || status > 299) throw new Error(`Renderer ${status}: ${json.error}${json.issues ? ' ' + JSON.stringify(json.issues).slice(0, 300) : ''}`);
  const files: RenderedFile[] = [];
  for (const f of json.files) {
    const r = await fetchFrom('Renderer file download', `${RENDERER}${f.url}`, { headers: rHeaders });
    files.push({ name: f.name, mime: f.mime, data: Buffer.from(await r.arrayBuffer()) });
  }
  return files;
}

// Names and acronyms that stay capitalised in sentence-case headings.
const KEEP_CASE = new Set(['Linkbot', 'Lark', 'HubSpot', 'WhatsApp', 'Telegram', 'SendPulse', 'ChatGPT', 'Singapore', 'LinkedIn',
  'Instagram', 'Facebook', 'TikTok', 'Google', 'Excel', 'Microsoft', 'I', 'S.O.A.R.',
  'Base', 'Suite']); // as in "Lark Base", "Lark Suite"
/** "Streamline Your Workflow With AI" → "Streamline your workflow with AI" (acronyms and names kept). */
export function sentenceCase(text: string): string {
  let first = true;
  return text.replace(/[A-Za-z0-9][\w'’.-]*/g, (w) => {
    const bare = w.replace(/[.'’-]+$/, '');
    let out = w;
    if (!first && !KEEP_CASE.has(bare) && !/^[A-Z0-9]{2,}s?$/.test(bare) && /^[A-Z][a-z'’-]*$/.test(bare)) out = w.charAt(0).toLowerCase() + w.slice(1);
    first = false;
    return out;
  });
}
/** "instantly" → "automatically", "instant" → "automatic" (brand rule), instead of failing the post over one word. */
export function replaceInstant(text: string): string {
  const like = (found: string, word: string) => (/^[A-Z]/.test(found) ? word.charAt(0).toUpperCase() + word.slice(1) : word);
  return text
    .replace(/\bin an instant\b/gi, (m) => like(m, 'automatically'))
    .replace(/\binstantly\b/gi, (m) => like(m, 'automatically'))
    .replace(/\binstant\b(?!\s+messag)/gi, (m) => like(m, 'automatic'))
    .replace(/\b(automatically)(?:,?\s+and\s+|,\s*|\s+)automatically\b/gi, '$1');
}
/** Apply it to every text a reader sees; image prompts and the spec's own keywords stay as they are. */
function fixWording(v: any, key = ''): any {
  if (typeof v === 'string') return ['image_prompt', 'kind', 'type', 'motion'].includes(key) ? v : replaceInstant(v);
  if (Array.isArray(v)) return v.map((x) => fixWording(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fixWording(x, k)]));
  return v;
}

/**
 * Deterministic tidy-up of the Copywriter's output, whichever AI wrote it: sentence-case headings (brand rule),
 * plain URLs instead of Markdown links (social platforms show the brackets), and no "instant/instantly".
 */
export function tidyCopy(copy: { hook?: string; caption: string; render: any; poll?: any }) {
  if (copy.hook) copy.hook = replaceInstant(copy.hook);
  copy.caption = replaceInstant(copy.caption);
  copy.render = fixWording(copy.render);
  if (copy.poll) copy.poll = fixWording(copy.poll);
  copy.caption = copy.caption.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_m, text, url) => (text === url || /^https?:/.test(text) ? url : `${text} ${url}`));
  const r = copy.render ?? {};
  if (typeof r.headline === 'string') r.headline = sentenceCase(r.headline);
  for (const sl of r.slides ?? []) if (typeof sl.heading === 'string') sl.heading = sentenceCase(sl.heading);
  for (const sc of r.scenes ?? []) if (typeof sc.title === 'string') sc.title = sentenceCase(sc.title);
}

export async function processPost(rec: BaseRecord, opts: RunOptions): Promise<'pending_approval' | 'failed'> {
  const table = required('LARK_TABLE_CONTENT_ID');
  const f = rec.fields;
  const postId = String(f.post_id);
  const outDir = path.join(RUNNER_DIR, 'out', postId);
  mkdirSync(outDir, { recursive: true });
  const plan = planFromRecord(f);
  const version = promptVersion();
  const attemptsBefore = Number(f.attempts ?? 0);
  if (!opts.dry) await updateRecord(table, rec.id, { status: 'generating', error: '' });

  // A rejected post is rewritten with the approver's comments (set by the Lark approval card, n8n W5).
  // That still applies when the rewrite failed and is being retried. Any other retry starts from what went wrong last time.
  const wasRejected = f.status === 'rejected' || (f.status === 'failed' && !!f.rejection_reason);
  // (only our own checks: telling the writer about a network or renderer error wouldn't help).
  const lastFailure = f.status === 'failed'
    ? String(f.error ?? '').split('\n').filter((l) => /^(Try \d+: )?(Wording|Brand check|Image check|Banned wording|Visual QC)/.test(l)).join('\n') : '';
  let feedback = lastFailure && !wasRejected ? `An earlier version failed our checks. Avoid this: ${lastFailure}` : wasRejected
    ? `The approver rejected the previous version. Apply this feedback fully: ${f.rejection_reason || 'No reason given: write a clearly different version (new hook and new visual).'}`
    : '';
  const reasons = opts.reasons ?? [];
  const failedTry = (attempt: number, why: string) => {
    const text = why.replace(/\s+/g, ' ').replace(/\.\./g, '.').trim();
    reasons.push(`Try ${attempt}: ${text.length > 450 ? `${text.slice(0, 447)}…` : text}`);
  };
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    opts.log(`  attempt ${attempt}/${opts.maxAttempts}: writing…`);
    try {
      // 1. Copywriter
      const copy = await generateJson({
        label: `copywriter ${postId}`, system: prompts.copywriter(), schema: CopywriterOut, temperature: 0.7,
        user: `Write this post. Include the "render" spec for its format.\n\n${JSON.stringify({ ...plan, reviewer_feedback: feedback }, null, 2)}`,
      });

      tidyCopy(copy.data);
      writeFileSync(path.join(outDir, `a${attempt}_copy.json`), JSON.stringify(copy.data, null, 2));

      // 2a. Fixed banned-phrase check (cheap, never misses)
      const banned = bannedPhrases(textsOf(copy.data));
      if (banned.length) {
        feedback = `Banned wording found, rewrite without it: ${banned.join('; ')}`;
        failedTry(attempt, `Wording: used ${banned.join('; ')}`);
        opts.log(`  ✗ ${feedback.slice(0, 220)}`);
        continue;
      }

      // 2b. Brand Checker (text)
      opts.log(`  attempt ${attempt}: brand check…`);
      const check = await generateJson({
        label: `brand-check ${postId}`, system: prompts.brandChecker(), schema: BrandCheckOut, temperature: 0,
        user: `Check this draft (approved_proof is empty).\n\n${JSON.stringify({ id: postId, platform: plan.platform, format: plan.format, pillar: plan.pillar, ...copy.data }, null, 2)}`,
      });
      const fails = check.data.checks.filter((c) => c.status === 'fail');
      if (check.data.result === 'fail' || fails.length) {
        feedback = `Brand check failed: ${fails.map((c) => `#${c.n} "${c.evidence ?? ''}" → ${c.fix ?? ''}`).join('; ') || check.data.summary}`;
        failedTry(attempt, `Brand check: ${fails.map((c) => [c.evidence && `"${c.evidence}"`, c.fix].filter(Boolean).join(' → ')).filter(Boolean).join('; ') || check.data.summary}`);
        opts.log(`  ✗ ${feedback.slice(0, 220)}`);
        continue;
      }

      // 3–4. Render + Visual QC. AI images are random, so an image-only failure is retried by
      // re-rendering (with the QC fixes added to the image brief) before rewriting the whole post.
      let spec = copy.data.render;
      let files: RenderedFile[] = [];
      let qcSummary = 'no media';
      let qcPassed = false;
      let qcProblems = '';
      for (let r = 1; r <= RENDER_TRIES; r++) {
        opts.log(`  attempt ${attempt}.${r}: rendering ${spec.kind}…`);
        files = await render(postId, spec);
        for (const file of files) writeFileSync(path.join(outDir, `a${attempt}.${r}_${file.name}`), file.data);
        const images: AiImage[] = files.filter((x) => x.mime.startsWith('image/')).slice(0, 8).map((x) => ({ data: x.data, mime: x.mime }));
        if (!images.length) { qcPassed = true; break; }
        opts.log(`  attempt ${attempt}.${r}: visual QC on ${images.length} image(s)…`);
        const qc = await generateJson({
          label: `visual-qc ${postId}`, system: prompts.visualQc(), schema: VisualQcOut, images, temperature: 0,
          user: `Images 1–${images.length} are the ${spec.kind === 'reel' ? 'review frames of a Reel' : 'post media'} for this post.\nHeadline/caption context: ${copy.data.hook}\n\nReturn your JSON verdict.`,
        });
        qcSummary = qc.data.summary;
        if (qc.data.result === 'pass') { qcPassed = true; break; }
        const fixes = qc.data.issues.map((i) => i.fix || i.problem).join(' ');
        feedback = `Visual QC failed: ${qc.data.issues.map((i) => `${i.problem} → ${i.fix ?? ''}`).join('; ')}. Adjust the image_prompt(s) or layout text accordingly.`;
        qcProblems = qc.data.issues.map((i) => i.problem).join('; ') || qc.data.summary;
        opts.log(`  ✗ ${feedback.slice(0, 220)}`);
        spec = withImageFixes(spec, fixes);
      }
      if (!qcPassed) failedTry(attempt, `Image check (${RENDER_TRIES} versions made, last one): ${qcProblems}`);
      if (!qcPassed) continue; // rewrite the post with the QC feedback

      // 5. Passed: save locally and write back for approval
      const result = { copy: copy.data, brandCheck: check.data, visualQc: qcSummary, models: { copy: copy.model, check: check.model }, promptVersion: version };
      writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2));
      const warns = check.data.checks.filter((c) => c.status === 'warn').map((c) => `#${c.n} ${c.evidence ?? ''}`);
      const caption = copy.data.poll
        ? `${copy.data.caption}\n\n[POLL] ${copy.data.poll.question}\n${copy.data.poll.options.map((o) => `• ${o}`).join('\n')}`
        : copy.data.caption;
      const qcNotes = [
        copy.provider === 'cloudflare' || check.provider === 'cloudflare'
          ? '⚠ Written or checked by the backup AI (Cloudflare) because Gemini was unavailable. Its checks are less strict, so read this one carefully.'
          : '',
        `Brand check: PASS. ${check.data.summary}`,
        warns.length ? `Warnings: ${warns.join('; ')}` : '',
        `Visual QC: ${qcSummary}`,
        copy.data.needs_human || check.data.needs_human ? `⚠ Needs human: ${copy.data.needs_human_reason ?? check.data.needs_human_reason ?? ''}` : '',
        `Attempt ${attempt} · models: ${copy.model} / ${check.model} · ${version}`,
      ].filter(Boolean).join('\n');

      if (!opts.dry) {
        // Preview: images first (slides, post, frames), plus the video itself for Reels. Max 10 files.
        const preview: { file_token: string }[] = [];
        for (const file of [...files.filter((x) => x.mime === 'video/mp4'), ...files.filter((x) => x.mime.startsWith('image/'))].slice(0, 10)) {
          preview.push({ file_token: await uploadAttachment(`${postId}_${file.name}`, file.data, file.mime) });
        }
        await updateRecord(table, rec.id, {
          hook: copy.data.hook,
          caption,
          hashtags: copy.data.hashtags.join(' '),
          cta_link: copy.data.cta_link,
          slides_json: JSON.stringify(spec, null, 2),
          visual_brief: JSON.stringify(copy.data.visual_brief ?? {}, null, 2),
          alt_text: copy.data.alt_text,
          ai_generated: copy.data.ai_generated && spec.kind !== 'none',
          ...(preview.length ? { preview } : {}),
          qc_notes: qcNotes,
          prompt_version: version,
          attempts: attemptsBefore + attempt,
          status: 'pending_approval',
          card_message_id: '', // a fresh approval card is sent for the new version (n8n W4)
          error: '',
        });
      }
      opts.log(`  ✓ ready for approval (attempt ${attempt})`);
      return 'pending_approval';
    } catch (e) {
      if (e instanceof QuotaExhaustedError) {
        // Not the post's fault: put it back in the queue as it was and stop the batch.
        if (!opts.dry) await updateRecord(table, rec.id, { status: f.status, error: f.error ?? '' });
        throw e;
      }
      const message = (e as Error).message;
      failedTry(attempt, `Technical error: ${message}`);
      opts.log(`  ✗ error: ${message.slice(0, 300)}`);
    }
  }

  if (!opts.dry) {
    await updateRecord(table, rec.id, { status: 'failed', attempts: attemptsBefore + opts.maxAttempts, error: reasons.join('\n') });
    await addFailureHistory(table, rec, reasons.join('\n')); // `error` is cleared on the next try; this stays
  }
  return 'failed';
}
