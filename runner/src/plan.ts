// W1 - Plan week: keeps a bank of planned posts so there's always something to generate and approve.
//   npm run plan                       → plan every missing week in the bank (Settings plan_weeks_ahead), skipping holidays
//   npm run plan -- --week 2027-01-11 [--dry]
// Each planned week gets posts_per_week posts as Content rows with status `planned`; W2 then generates them.
import { generateJson, QuotaExhaustedError, fallback, quota } from './ai.js';
import { PlannerOut, prompts } from './agents.js';
import { createRecord, readSettings, searchRecords, sendAlert } from './lark.js';
import { required } from './env.js';

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const onlyWeek = args.includes('--week') ? args[args.indexOf('--week') + 1] : undefined;
const DAY = 86_400_000;
const SGT = 8 * 3600_000;
const table = required('LARK_TABLE_CONTENT_ID');

const settings = await readSettings();
if (settings.agent_switches?.planner === false) {
  console.log('Planner is switched off (Settings agent_switches.planner).');
  process.exit(0);
}
const q = settings.ai_quota ?? {};
quota.perModelPerDay = Number(q.requests_per_model_per_day ?? 20);
quota.perModel = Object.fromEntries(Object.entries(q.per_model ?? {}).map(([m, n]) => [m, Number(n)]));
const fb = settings.ai_text?.fallback ?? {};
fallback.enabled = fb.enabled !== false;
if (Array.isArray(fb.models) && fb.models.length) fallback.models = fb.models;

const perWeek: Record<string, number> = settings.posts_per_week ?? { linkedin: 3, instagram: 3, facebook: 3, tiktok: 2 };
const weeksAhead = Number(settings.plan_weeks_ahead ?? 3);
const minDaysAhead = Number(settings.plan_days_ahead ?? 7);
const leadMs = Number(settings.approval_lead_hours ?? 24) * 3600_000;

// --- Calendar helpers (all in Singapore time) ---
const sgtDate = (ms: number) => new Date(ms + SGT).toISOString().slice(0, 10);
const sgtMidnight = (ymd: string) => Date.parse(`${ymd}T00:00:00+08:00`);
const weekday = (ymd: string) => (new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7; // Mon = 0
function mondayOnOrAfter(ms: number): number {
  const ymd = sgtDate(ms);
  const dow = weekday(ymd);
  return sgtMidnight(ymd) + (dow ? (7 - dow) * DAY : 0);
}
const mondayOf = (ms: number) => { const ymd = sgtDate(ms); return sgtMidnight(ymd) - weekday(ymd) * DAY; };
function isoWeek(ms: number): number {
  const d = new Date(ms + SGT);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7)); // Thursday of this week
  const jan4 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d.getTime() - jan4.getTime()) / DAY - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
}

// Holidays and breaks (Settings blackout_dates): [{ "date": "YYYY-MM-DD" } | { "from": "...", "to": "..." }]
const blackout = new Set<string>();
for (const b of (settings.blackout_dates ?? []) as any[]) {
  if (b.date) blackout.add(b.date);
  if (b.from && b.to) for (let t = sgtMidnight(b.from); t <= sgtMidnight(b.to); t += DAY) blackout.add(sgtDate(t));
}

// Allowed posting slots per platform, from Settings posting_times (e.g. "Tue-Thu 08:30", "12:30 or 19:30").
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function slots(platform: string): { days: number[]; times: string[] } {
  const raw = String(settings.posting_times?.[platform] ?? '');
  const times = (raw.match(/\d{1,2}:\d{2}/g) ?? ['12:30']).map((t) => t.padStart(5, '0'));
  const range = raw.match(/(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s*-\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/);
  const days = range ? DAYS.slice(DAYS.indexOf(range[1]), DAYS.indexOf(range[2]) + 1).map((d) => DAYS.indexOf(d)) : [0, 1, 2, 3, 4, 5, 6];
  return { days, times };
}

// --- Which weeks need planning ---
const rows = await searchRecords(table);
const plannedWeeks = new Set(rows.filter((r) => r.fields.scheduled_at).map((r) => sgtDate(mondayOf(Number(r.fields.scheduled_at)))));
const recentTopics = rows
  .slice()
  .sort((a, b) => Number(b.fields.scheduled_at ?? 0) - Number(a.fields.scheduled_at ?? 0))
  .slice(0, 60)
  .map((r) => String(r.fields.topic ?? ''))
  .filter(Boolean);

const targets: string[] = [];
if (onlyWeek) targets.push(onlyWeek);
else {
  let monday = mondayOnOrAfter(Date.now() + minDaysAhead * DAY);
  for (let counted = 0, guard = 0; counted < weeksAhead && guard < 30; guard++, monday += 7 * DAY) {
    const days = [0, 1, 2, 3, 4, 5, 6].map((i) => sgtDate(monday + i * DAY));
    if (days.every((d) => blackout.has(d))) continue; // a full break week doesn't count towards the bank
    counted++;
    if (!plannedWeeks.has(sgtDate(monday))) targets.push(sgtDate(monday));
  }
}
if (!targets.length) {
  console.log(`Bank is full: the next ${weeksAhead} posting weeks are already planned.`);
  process.exit(0);
}
console.log(`Planning week(s) starting ${targets.join(', ')}${dry ? ' [DRY RUN, no Base writes]' : ''}`);

// --- Plan each week ---
const SHORT: Record<string, string> = { linkedin: 'LI', instagram: 'IG', facebook: 'FB', tiktok: 'TT' };
for (const weekStart of targets) {
  const mondayMs = sgtMidnight(weekStart);
  const open = [0, 1, 2, 3, 4, 5, 6].map((i) => sgtDate(mondayMs + i * DAY)).filter((d) => !blackout.has(d));
  const allowed = Object.fromEntries(Object.keys(perWeek).map((p) => [p, slots(p)]));
  const input = {
    today: sgtDate(Date.now()),
    target_week_start: weekStart,
    open_days: open.map((d) => `${d} (${DAYS[weekday(d)]})`),
    allowed_slots: Object.fromEntries(Object.entries(allowed).map(([p, s]) => [p, { days: s.days.map((d) => DAYS[d]), times: s.times }])),
    settings: { posts_per_week: perWeek, content_mix: settings.content_mix, timezone: 'Asia/Singapore' },
    recent_topics: recentTopics,
    approved_proof: [],
    analyst_recommendations: [],
  };

  let feedback = '';
  let plan: ReturnType<typeof PlannerOut.parse> | null = null;
  let madeBy = '';
  for (let attempt = 1; attempt <= 3 && !plan; attempt++) {
    let res;
    try {
      res = await generateJson({
        label: `planner ${weekStart}`, system: prompts.planner(), schema: PlannerOut, temperature: 0.8,
        user: 'Plan this week. Use only open_days and allowed_slots for publish_at (Singapore time, format YYYY-MM-DDTHH:MM+08:00), '
          + 'and at most one post per platform per day. approved_proof is empty, so plan no "prove" posts: give that share to educate '
          + `and show, and say so in mix_notes. Use format "image" for single images.${feedback}\n\n${JSON.stringify(input, null, 2)}`,
      });
    } catch (e) {
      if (e instanceof QuotaExhaustedError) {
        console.log(`Stopped: ${e.message}`);
        if (!dry) await sendAlert(`⚠️ Planner: ${e.message} The week of ${weekStart} isn't planned yet; it will be tried again on the next run.`);
        process.exit(0);
      }
      throw e;
    }
    // Deterministic checks: counts per platform, open days, allowed slots, one post per platform per day.
    const problems: string[] = [];
    for (const [p, n] of Object.entries(perWeek)) {
      const got = res.data.posts.filter((x) => x.platform === p).length;
      if (got !== n) problems.push(`${p}: ${got} posts, need exactly ${n}`);
    }
    const seen = new Set<string>();
    for (const x of res.data.posts) {
      const m = x.publish_at.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
      if (!m) { problems.push(`bad publish_at "${x.publish_at}"`); continue; }
      const [, day, time] = m;
      if (!open.includes(day)) problems.push(`${x.platform} on ${day}: not an open day`);
      if (!allowed[x.platform].days.includes(weekday(day)) || !allowed[x.platform].times.includes(time)) problems.push(`${x.platform} at ${day} ${time}: not an allowed slot`);
      if (seen.has(`${x.platform}-${day}`)) problems.push(`${x.platform} has two posts on ${day}`);
      seen.add(`${x.platform}-${day}`);
      if (x.pillar === 'prove') problems.push(`"${x.topic}": no "prove" posts while approved_proof is empty`);
    }
    if (problems.length) {
      feedback = `\n\nYour previous plan broke these rules. Fix them and return the full plan again: ${problems.slice(0, 10).join('; ')}`;
      console.log(`  attempt ${attempt}: ${problems.slice(0, 4).join('; ')}`);
      continue;
    }
    plan = res.data;
    madeBy = `${res.provider}:${res.model}`;
  }
  if (!plan) {
    if (!dry) await sendAlert(`⚠️ Planner couldn't make a valid plan for the week of ${weekStart} after 3 tries. It will try again on the next run.`);
    continue;
  }
  console.log(`  plan OK (${madeBy}) · ${plan.mix_notes.slice(0, 200)}`);

  // IDs: W<ISO week>-<platform>-<n>, numbered by posting time per platform.
  const week = String(isoWeek(mondayMs)).padStart(2, '0');
  const counters: Record<string, number> = {};
  const posts = plan.posts.slice().sort((a, b) => a.publish_at.localeCompare(b.publish_at));
  for (const x of posts) {
    counters[x.platform] = (counters[x.platform] ?? 0) + 1;
    const id = `W${week}-${SHORT[x.platform]}-${String(counters[x.platform]).padStart(2, '0')}`;
    const when = Date.parse(x.publish_at);
    const fields = {
      post_id: id, platform: x.platform, status: 'planned', pillar: x.pillar, segment: x.segment,
      format: x.format === 'single_image' ? 'image' : x.format, topic: x.topic,
      hook: [x.angle && `Angle: ${x.angle}`, x.cta && `CTA: ${x.cta}`].filter(Boolean).join(' · '),
      scheduled_at: when, approval_deadline: when - leadMs, attempts: 0,
    };
    if (!dry) await createRecord(table, fields);
    console.log(`  ${dry ? '[dry] ' : ''}${id} ${x.publish_at.slice(0, 16)} ${x.platform}/${fields.format}/${x.pillar}/${x.segment} · ${x.topic.slice(0, 80)}`);
  }
  if (!dry) await sendAlert(`🗓️ Planner: ${posts.length} posts planned for the week of ${weekStart}. They'll be written and sent for approval automatically.`);
}
