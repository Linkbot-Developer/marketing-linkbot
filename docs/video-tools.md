# AI video with real-looking people: options (26 Nov 2026)

Today our Reels and TikToks are built from **AI photos with slow camera moves** (Ken Burns), designed text and an AI voice-over. That's free and on-brand, but nobody moves or speaks. These are the realistic options for "a person talking" or "people doing something".

Prices and free tiers change often. **Check current pricing before deciding**, and get approval for any paid plan.

## The two kinds of "people video"
1. **A presenter talking to camera** (an "AI avatar"): a realistic person who speaks our script with lip-sync. Good for tips, explainers and "3 signs you need automation" style TikToks.
2. **People doing something** ("text or image to video"): a short 5–10 second clip, for example an owner checking a phone, a team packing orders, or a relieved smile. Good as scenes inside our existing Reels.

## Options
| Tool | Type | API for automation? | Cost (indicative) | Notes |
|---|---|---|---|---|
| **HeyGen** | Talking AI presenter (stock avatars, or a custom one) | ✅ Yes | Paid plans; API usage priced per minute | Same company as HyperFrames, which we already use for Reels. Strong lip-sync and many voices, including British English. |
| **Synthesia** | Talking AI presenter | ✅ Yes (higher plans) | Paid, more corporate pricing | Very polished, aimed at training videos |
| **D-ID** | Talking photo or presenter | ✅ Yes | Paid, low entry price | Can animate one of our FLUX photos into a speaking presenter; cheaper but less natural |
| **Google Veo** (via the Gemini API) | Text or image to video, with sound | ✅ Yes | Paid per second (no free API tier) | Very realistic people and actions; we already have the Gemini key |
| **Kling**, **Runway**, **Luma**, **Hailuo (MiniMax)** | Text or image to video | ✅ Mostly | Paid per clip; some have small free monthly credits in their apps | Good motion; quality varies by model |
| **fal.ai** or **Replicate** | One account giving access to many video models (Kling, Wan, Veo, LTX and others) | ✅ Yes | Pay per clip (often cents to under a dollar per 5 s clip) | Easiest way to try several models with one key and no monthly plan |
| **Wan / LTX-Video** (open source) | Text or image to video | Self-hosted | Free software, but needs a GPU server | Not possible on our 1 GB droplet; only via a GPU service such as fal.ai |
| **Higgsfield** | Creator studio built on several video models | Limited | Subscription | Good for hand-made videos; less suited to full automation |

**No free option makes reliable people videos automatically.** The free tiers are app credits with watermarks or daily limits, not usable through an API.

## Recommendation
1. **Now (free, done 26 Nov):** more people in everything we already make. The new "people first" brief requires at least 3 of every 5 Reel scenes to be photos of people doing the thing described, people photos on carousel covers, and candid documentary-style shots. This already feels much less like a slideshow.
2. **Next, low cost (about US$5–20 a month at our volume):** **image to video via fal.ai**. We already generate a people photo for each Reel scene; a video model turns 2–3 of those photos into 5-second moving clips (typing, glancing at the phone, smiling with relief). HyperFrames then mixes them with our text, voice-over and logo. At 2 TikToks and 3 Reels a week, that's about 40–60 short clips a month.
3. **Later, if management wants a recurring "face" (about US$30–100+ a month):** an **AI presenter via HeyGen** for tip-style TikToks, speaking as "we, Linkbot". It's labelled AI-generated, never a named real person, and makes no personal claims (`CLAUDE.md`, `agents/copywriter.md`).

## Rules that apply whichever tool we pick
- **Label it as AI-generated** on every platform (TikTok's AI-generated flag, Instagram's AI label).
- **No real people's likeness or voice** without written consent, and no named fake employees or customers.
- **No readable text or logos** generated inside the video; our overlays add all text.
- **Human approval** of every video, as now.
- **Budget** goes in the Settings `monthly_budget_caps_usd` row, with an alert before the cap.
