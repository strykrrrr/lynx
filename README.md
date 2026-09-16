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

## Sharing
- Scan links look like `yoursite.netlify.app/?ca=<address>`
- Practice coins: `?practice=slow-rug`, `freeze`, `pulled`, `new`, `clean`

## Tuning
All thresholds are in `SETTINGS` at the top of `site/js/engine.mjs`, and the
score weights are in `WEIGHTS` right below. Test on real coins that rugged and
coins that survived before going public.

## Limits right now
- Solana only. Robinhood Chain and BNB come next.
- Live scans read the first and latest ~300 transactions and look up funders
  for up to 60 wallets, to stay fast and inside free API limits.
- Caches reset when Netlify restarts the function. A shared cache and rate
  limiting come with the public record (phase 5).
- Check the Netlify free plan limits for function runs before heavy traffic.
- Check the Bubblemaps link format works; update it in `site/js/app.mjs` if not.
