# Linkbot Runner

Runs the AI agents on posts in the Lark Base. This is the local version of n8n workflows W2 (Generate) and W3 (Quality check).

```
Lark Base (status planned)
  → Copywriter (Gemini free tier for now) → banned-phrase guard → Brand Checker
  → Renderer (image / carousel / story / reel) → Visual QC (looks at the images)
  → retries with feedback (re-render images up to 3×, rewrite up to max_generation_attempts)
  → back to Lark Base: copy, preview, QC notes, prompt version, status pending_approval (or failed + error)
```

## Run
```bash
npm run daily                            # the normal way: as many planned posts as today's free AI quota allows
                                         # (starts the renderer itself, earliest posting date first)
cd ../renderer && npm start              # for the manual commands below, in another terminal
cd runner && npm run run -- --post W49-IG-03   # one post (planned, or failed to retry)
npm run run -- --limit 3                 # next 3 planned posts, earliest first
npm run run -- --post W49-IG-02 --dry    # no writes to Lark (files still saved to out/)
```
Settings come from the Lark Base **Settings** table (`max_generation_attempts`, `agent_switches.generator`, `ai_quota`, `plan_days_ahead`, `posts_per_week`) and from `.env` (`AI_TEXT_PROVIDER`, `GEMINI_TEXT_MODELS`, `CLAUDE_MODEL`).

## Planning (W1): a bank of upcoming posts
`npm run plan` (n8n W1 runs it every Monday through the server) keeps the next `plan_weeks_ahead` posting weeks planned (default 3, starting at least `plan_days_ahead` days from today):
- Each empty week gets exactly `posts_per_week` posts, at the allowed `posting_times`, following the `content_mix`, with topics that don't repeat recent ones. Until there are approved case studies, it plans no "prove" posts.
- `blackout_dates` (holidays, breaks) never get posts, and a fully blacked-out week is skipped.
- The AI's plan is checked by code (counts, times, open days, one post per platform per day) and retried with feedback if wrong. IDs are assigned as `W<ISO week>-<LI|IG|FB|TT>-<n>`.
- `--week YYYY-MM-DD` plans one specific week; `--dry` shows the plan without writing.

Generation then picks planned posts up to `ai_quota.generate_days_ahead` days ahead (now 28), so the bank is written and sent for approval in good time.

## Runs automatically every day
**On the server** (once it's live), n8n **W2** starts it at 17:00 Singapore time through the renderer's `POST /jobs/daily`, which runs `deploy/run-daily.sh` (see `docs/deploy.md`).

**Until then**, the Windows scheduled task **"Linkbot Marketing - Daily generation"** runs `scripts/daily-run.ps1` at **16:30 PC time**. That's after the quota reset, and if the PC was off it runs as soon as it's back on. Each day's log is in `out/daily-<date>.log`. To change or stop it, use Task Scheduler. Once the renderer is on the server, n8n takes this over.

After each post is ready, the runner calls n8n W4 so the approval card goes out at once. Failed posts, a crash, or running out of quota with posts close to their deadline are reported in the Marketing Alerts group. Posts already past their approval deadline are left alone, because n8n W7 skips them.

## Failed posts are retried
- A post that fails all its tries in one run is marked `failed`. The next daily runs try it again, up to 3 runs in all (3 × `max_generation_attempts` tries), while it can still be approved in time. Each failed post gets its own alert in the group with the reason for every try and what happens next. The same reasons are saved in Lark Base: `error` holds the latest run (cleared when the post is tried again) and `failure_history` keeps every failed run with its date. After that, set its `status` to `planned` by hand.
- Posts that failed while **publishing** are never rewritten: they were already approved.
- "Instantly" and "instant" are replaced with "automatically" and "automatic" instead of failing the post. The other banned words still send it back for a rewrite.
- A render may take up to 20 minutes (`src/net.ts`). Node's `fetch` gives up after 5, which made slow video renders fail with "fetch failed".

## Publishing (W8): Facebook and Instagram
`npm run publish` posts every **approved** post whose `scheduled_at` has come, on the platforms in Settings `publish_platforms` (now Facebook and Instagram), through the Meta Graph API (`src/meta.ts`). n8n W8 checks every 15 minutes and, when something is due, starts it through the server's `POST /jobs/publish`.
- The media are the post's `preview` attachments. Facebook: text, photo, multi-photo post (for carousels) and video. Instagram: image, carousel and Reel.
- Instagram downloads images from a public link. So each image is first uploaded to the Page as a **hidden, unpublished photo**, Instagram is given that photo's link, and the hidden photo is deleted afterwards. Reels are uploaded straight to Instagram.
- The caption is the approved caption, plus the `cta_link` on Facebook (links aren't clickable in Instagram captions), then the hashtags. No AI note is added to captions on any platform.
- It saves `platform_post_id`, `published_at` and `status = published`, and posts the link to the alerts group. A failure is retried on the next runs (3 tries in all), then the post is marked `failed`. A post more than `publish_grace_hours` (6) late is skipped, never posted late. `pause_publishing` stops everything.
- `--dry` lists what's due. `--test <post_id>` publishes that post's media now and writes nothing back. An unapproved post goes out with a "test post" caption instead of its copy.
- It needs `META_PAGE_ACCESS_TOKEN`, `META_PAGE_ID` and `META_IG_USER_ID` in `.env` (see `docs/platform-setup.md`).

## Free AI quota and planning
- Gemini's free tier allows **20 requests per model per day**. With 6 models (4 Flash, then 2 Flash-Lite as fallbacks) that's about 120 a day, and it resets at midnight US Pacific time, about 16:00 in Singapore.
- Every call is counted in `out/ai-usage.json`, so several runs on the same day share one budget. A model that reports its daily limit isn't tried again until the reset.
- Each run works out how many posts fit: (requests left − `reserve_calls`) ÷ `calls_per_post_estimate`. It also prints whether the weekly plan (`posts_per_week`) fits the free tier. The default plan of 11 posts needs about 55 requests, against about 530 a week.
- Posts are generated earliest posting date first, and only if they're due within `generate_days_ahead`. A warning lists any post that is already inside the `plan_days_ahead` approval window.
- If the quota runs out mid-run, the post goes back to `planned` and the run stops cleanly.

## Free backup AI (Cloudflare Workers AI)
When **every** Gemini model is used up or overloaded, the runner switches to Cloudflare Workers AI (same free account as the photos, no extra sign-up):
- **Writing:** Llama 4 Scout (cleaner, less salesy copy)
- **Brand check:** GPT-OSS 120B (strict, catches unproven claims)
- **Visual check:** Mistral Small 3.1, then Llama 4 Scout (models that can see images)

It's limited to `max_neurons_per_day` (default 6,000 of Cloudflare's free 10,000 a day, which resets at 00:00 UTC), so the rest is kept for photos. Usage is counted in `out/cf-usage.json`. Posts made with the backup say so at the top of their QC notes (and on the approval card), because its checks are less strict than Gemini's.
Settings: `ai_text.fallback` in Lark (`enabled`, `writer_models`, `models`, `vision_models`, `max_neurons_per_day`). To test it without touching Gemini, run `AI_FORCE_BACKUP=1 npm run run -- --post <id> --dry`.

Every model's output is also tidied automatically: headings are put in sentence case (names like Lark, HubSpot and WhatsApp stay capitalised), and Markdown links in captions become plain links.

## Notes
- Lark is accessed as the **app** (tenant token), exactly as n8n will be. The Base must be shared with the app.
- `AI_TEXT_PROVIDER=claude` switches to Claude (paid, `claude-opus-5-5` by default, `CLAUDE_MODEL` to override). It has no daily cap, and server-side refusal fallback is on. It's off until billing is approved.
- The free-tier checkers can miss things, so a fixed banned-phrase list (`src/pipeline.ts`) runs first, and **human approval is the final gate**.
