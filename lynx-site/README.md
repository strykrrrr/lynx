# Lynx

Paste a contract address, get a plain-English rug check: on-chain behaviour,
the chart, the socials and the story behind the coin. Solana, BNB Chain and
Robinhood Chain.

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

## What's here
| Piece | Where |
|---|---|
| Scoring engine (shared by site, bot and backtests) | `site/js/engine.mjs` and friends |
| Live scan endpoint | `netlify/functions/scan.mjs` → `/api/scan?mint=…&chain=…` |
| Public track record | `netlify/functions/record.mjs` → `/api/record`, page at `/record.html` |
| Hourly follow-up job (what happened 24h later) | `netlify/functions/followup.mjs` |
| Telegram bot | `netlify/functions/telegram.mjs` → `/api/telegram` |
| Watchlist alerts, every 15 minutes | `netlify/functions/alerts.mjs` |
| Link previews for shared scans | `netlify/functions/share.mjs` → `/s/<address>` |
| EVM chains (BNB, Robinhood) | `netlify/shared/evm.mjs` |
| Backtest against coins that already rugged | `scripts/backtest.mjs` |

## Testing Lynx against real rugs
Because Solana history is permanent, Lynx can replay a coin as it looked an hour
after launch and see whether it would have caught what came next.

    HELIUS_API_KEY=xxx node scripts/backtest.mjs data/labels.json 60

`data/labels.json` is a list of
`{ "mint": "...", "chain": "auto", "label": "rug" | "survivor", "note": "..." }`.
Leave the label out and it's filled in from the coin's market today; leave the
chain out and it's detected. Two coins are already in there as a starting point:

- **WhiteWhale** (Solana), labelled *survivor*: it fell about 60% when its largest
  holder sold, months after launch. Lynx should call that thin selling, not a rug.
  If it says "soft rug", the sell-off check is too trigger-happy.
- **LIBRA** (Solana), labelled *rug*: peaked at $4-5B in February 2025 and collapsed.
  Insider concentration, so the cluster and holdings checks should fire at the
  one-hour mark.
- **LAPTOP** (Base), labelled *rug*: a heavily sniped launch that fell from billions
  to about $90M. Lynx should catch the bundle and the wallet clusters.

Always check the symbol the script prints before trusting a row. Copycats reuse
famous names, so an address found by searching a name is often the wrong coin.

Solana coins are replayed as they looked N minutes after launch. EVM coins are
scanned as they are today, since replay needs archive logs Lynx doesn't read yet,
so treat those rows as "would it catch it now" rather than "would it have warned
in time". The script prints how many rugs were caught, how many
survivors were wrongly flagged, a score-cutoff sweep, and which warnings actually
predicted a rug, then writes `data/backtest-results.json`.

Collect the mints from coins you watched die, from your own trade history, or
from the track record once it fills up. Coins that were widely trusted and rugged
anyway are the most useful rows in the file.

## Telegram bot
1. Message @BotFather, `/newbot`, copy the token.
2. Add `TELEGRAM_BOT_TOKEN` in Netlify's environment variables (mark it secret).
3. Point the webhook at your site:
   `https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://YOUR-SITE/api/telegram`
4. In the chat: paste an address to scan, `/watch <address>` to be told if it gets
   worse, `/list`, `/unwatch <address>`.

Alerts run every 15 minutes and message you when a watched coin's verdict worsens,
its score jumps 25 points, or a critical warning appears.

## Optional keys (Netlify → Project configuration → Environment variables)
| Key | What it turns on | Cost |
|---|---|---|
| `HELIUS_API_KEY` | Live Solana scans (required) | Free tier to start |
| `TELEGRAM_BOT_TOKEN` | The Telegram bot and watchlist alerts | Free |
| `TELEGRAM_WEBHOOK_SECRET` | Optional: rejects webhook calls that aren't from Telegram | Free |
| `RPC_BSC` | Optional: your own BNB Chain RPC (a public one is used otherwise) | Usually free |
| `RPC_ETHEREUM` | Optional for coin scans, Alchemy needed for Ethereum wallet checks | Alchemy free tier |
| `RPC_BASE` | Optional: your own Base RPC (a public one is used otherwise) | Usually free |
| `RPC_ROBINHOOD` | Robinhood Chain scans (a free public endpoint is used otherwise) | Alchemy free tier |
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

## How the score works
The score leans on the worst findings, so bad signals can't be averaged away:
40% the weighted average of all checks, 60% the average of the three worst,
plus 12 points per high-risk warning, 3 per watch note, and points for anything
RugCheck flagged that Lynx could confirm. Failed organic signs count as a check
of their own.

## Verdicts
- **Avoid**: any critical warning, two or more high-risk warnings, or score 65+
- **Risky**: one high-risk warning, score 35–64, or under half the organic signs passing
- Coins under 30 minutes old never get a green verdict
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
- Chart checks use GeckoTerminal's one-minute candles, and fall back to 15-second candles
  built from the sampled trades when a coin is too new for them.
- The organic signs and chart thresholds are starting points. Tune `CHART_SETTINGS`
  (site/js/chart.mjs) and `ORGANIC_SETTINGS` (site/js/organic.mjs) on real coins.
- Post labels are rules of thumb. "Criticism without proof" can still be right, so Lynx says so.
- Live scans read the first and latest ~300 transactions and look up funders
  for up to 60 wallets, to stay fast and inside free API limits.
- Caches reset when Netlify restarts the function. A shared cache and rate
  limiting come with the public record (phase 5).
- Check the Netlify free plan limits for function runs before heavy traffic.
- Check the Bubblemaps link format works; update it in `site/js/app.mjs` if not.
