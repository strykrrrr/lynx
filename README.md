# Lynx website

Paste a Solana contract address, get a plain-English rug check.

```
site/                    the website (page, styles, scoring engine, practice coins)
netlify/functions/scan.mjs   live scan endpoint: /api/scan?mint=<address>
netlify.toml             tells Netlify where everything is
tests/                   run with: npm test
```

## Option 1: quick look (practice coins only)
1. Go to https://app.netlify.com/drop
2. Drag the **site** folder onto the page.

You get a live link right away. The practice coins work, but live scans
don't, because drag-and-drop only uploads the page files, not the scan function.

## Option 2: full site with live scans (GitHub, no coding tools needed)
1. Create a free account at github.com and make a new **private** repository.
2. Click **Add file → Upload files** and drag in everything from this folder
   (`site`, `netlify`, `tests`, `netlify.toml`, `package.json`, `README.md`). Commit.
3. At app.netlify.com choose **Add new project → Import an existing project → GitHub**
   and pick the repository. Leave the build settings as they are and deploy.
4. In Netlify open **Project configuration → Environment variables**, add
   `HELIUS_API_KEY` with your Helius key, then **Deploys → Trigger deploy**.

Never put the key in any file. Anyone can read files that are part of a website.

## Option 3: Netlify CLI (needs Node.js from nodejs.org)
```
npx netlify-cli login
npx netlify-cli deploy --prod
npx netlify-cli env:set HELIUS_API_KEY your_key_here
npx netlify-cli deploy --prod
```
To run it on your own computer with live scans: `npx netlify-cli dev`
(after setting the key with env:set, or in a local `.env` file that you never upload).

## Optional keys (Netlify → Project configuration → Environment variables)
| Key | What it turns on | Cost |
|---|---|---|
| `HELIUS_API_KEY` | Live scans (required) | Free tier to start |
| `X_BEARER_TOKEN` | Reads recent X posts about the coin: farmed shilling, copy-paste raids, warnings with proof, criticism without proof, brand-new project accounts | Pay per use on the official X API, roughly $0.005 per post read and $0.01 per profile lookup. A scan reads up to 50 posts, so budget roughly $0.25–0.75 per coin. Results are reused for 30 minutes, and each server instance caps itself at 30 X searches an hour. Set a spending limit in the X developer console. |
| `ANTHROPIC_API_KEY` | AI sorting of X posts (hype, warning, FUD, hate) and a one-line narrative | Uses Claude Haiku, a small cost per scan. Without it, Lynx sorts posts with keyword rules. |

Tick "Contains secret values" for every key. Never put keys in files.

The coin's story (narrative) is gathered for free from: the X post the coin
links to (through X's free embed endpoint, no key), the token description,
the website's description, and the Telegram group description. With
`ANTHROPIC_API_KEY`, Claude also explains hidden references (like XBT being an
old exchange code for Bitcoin).

What works for free without X: linked socials from the token metadata and DEX
Screener, posts used as borrowed narratives, website load check, domain age,
websites that show a different contract, Telegram group or channel size, and
keyword-based narrative tags.

Lynx does not scrape X. Scraping breaks X's rules and gets blocked.

## Verdicts
- **Avoid**: any critical warning, three or more high-risk warnings, or score 65+
- **Risky**: any high-risk warning, or score 35–64
- **Not enough data yet**: too new or too little data
- **No obvious red flags**: nothing bad found, but not enough proof of real activity
- **Looks organic**: nothing bad found, the chart looks natural, and at least 6 organic
  signs pass (75%+ of the ones with data)

Chart data comes from GeckoTerminal's free API (1-minute candles, about 30 calls a
minute without a key). Scans reuse candles for 60 seconds.

## Logo and share image
Save the Higgsfield images as `site/assets/logo.png` (square logo) and
`site/assets/og.png` (wide banner). Then in `site/index.html`, replace both
`https://YOUR-SITE` with your Netlify address so X can show the banner.

## Sharing
- Scan links look like `yoursite.netlify.app/?ca=<address>`
- Practice coins: `?practice=slow-rug`, `freeze`, `pulled`, `new`, `clean`

## Tuning
All thresholds are in `SETTINGS` at the top of `site/js/engine.mjs`, and the
score weights are in `WEIGHTS` right below. Test on real coins that rugged and
coins that survived before going public.

## Limits right now
- Solana only. Robinhood Chain and BNB come next.
- Reused socials (the same X account on many dead coins) needs a scan database; it comes with the public record.
- Telegram is only checked from its public page (size and type), not message history.
- Chart checks need at least 15 one-minute candles, so coins only a few minutes old show no chart verdict.
- The organic signs and chart thresholds are starting points. Tune `CHART_SETTINGS`
  (site/js/chart.mjs) and `ORGANIC_SETTINGS` (site/js/organic.mjs) on real coins.
- Post labels are rules of thumb. "Criticism without proof" can still be right, so Lynx says so.
- Live scans read the first and latest ~300 transactions and look up funders
  for up to 60 wallets, to stay fast and inside free API limits.
- Caches reset when Netlify restarts the function. A shared cache and rate
  limiting come with the public record (phase 5).
- Check the Netlify free plan limits for function runs before heavy traffic.
- Check the Bubblemaps link format works; update it in `site/js/app.mjs` if not.
