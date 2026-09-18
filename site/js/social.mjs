// Social checks: linked socials, website, Telegram, X account, what people are
// posting (farmers, copy-paste shills, warnings, FUD), and the coin's narrative.
// Pure functions: the Netlify function gathers the data, this file judges it.
//
// d.social shape (every part optional):
// { links: { twitter, telegram, website },
//   description,
//   website:  { domain, freeHost, registeredTs, reachable, title, mentionsMint, otherMints: [] },
//   telegram: { name, kind: "group"|"channel"|"user"|"missing", members },
//   xAccount: { username, createdTs, followers, following },
//   posts:    [{ id, text, createdTs, author: { id, username, createdTs, followers, following, description } }],
//   ai:       { labels: { postId: "hype"|"warning"|"fud"|"hate"|"neutral" }, farmed: [postId], narrative } }

const DAY = 86_400;

export const SOCIAL_SETTINGS = {
  newDomainDays: 7,
  newXAccountDays: 14,
  farmerAgeDays: 30,
  farmerFollowers: 50,
  farmerScore: 2,          // signals needed to call an account farmer-like
  minPostsToJudge: 8,
  dupSimilarity: 0.8,      // word-overlap needed to count as copy-paste
  burstWindowSec: 600,
};

// ---- text helpers -------------------------------------------------------------
const norm = (t) => (t || "")
  .toLowerCase()
  .replace(/https?:\/\/\S+/g, " ")
  .replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, " ")
  .replace(/[@#$]\w+/g, " ")
  .replace(/[^a-z\s]/g, " ")
  .replace(/\s+/g, " ")
  .trim();

const words = (t) => new Set(norm(t).split(" ").filter((w) => w.length > 2));

function similarity(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / Math.min(a.size, b.size);
}

const has = (text, list) => list.some((re) => re.test(text));
const pct = (x) => `${Math.round(x * 100)}%`;

// ---- narrative ----------------------------------------------------------------
const NARRATIVES = [
  ["Rewards token", /\b(rewards?|dividends?|reflections?|paid out|pays? out|passive income|holders? (earn|get)|airdrops? to holders)\b/],
  ["Big coin play", /\b(btc|bitcoin|xbt|sats|eth|ethereum|ether)\b/],
  ["Community takeover", /\b(cto|community takeover)\b/],
  ["AI and agents", /\b(ai|agi|agent|agents|gpt|llm|claude|grok|neural|robot|bot)\b/],
  ["Animals", /\b(dog|doge|cat|kitty|frog|pepe|inu|shib|penguin|monkey|ape|bird|fish|hamster|capybara|bear|bull|goat|horse|seal|otter|duck)\b/],
  ["Stocks and real-world assets", /\b(stock|stocks|nvda|nvidia|tsla|tesla|aapl|tokenized|rwa|xstock|equity|gold|silver|house|houses|real estate)\b/],
  ["Tech and tools", /\b(app|launchpad|protocol|dex|swap|screener|terminal|tool|tools|scanner|infra|platform|wallet|sdk|api)\b/],
  ["Politics", /\b(trump|maga|biden|election|president|senate|vote|politic\w*)\b/],
  ["Internet culture", /\b(meme|wojak|chad|based|brainrot|npc|sigma|skibidi|rizz|gyatt|cope|mog|aura)\b/],
  ["Streamers and influencers", /\b(streamer|stream|kick|twitch|tiktok|youtuber|influencer|podcast)\b/],
  ["Games", /\b(game|games|gaming|play|arcade|pixel|rpg)\b/],
];

// Tickers that mean something to people who know.
const TICKER_MEANINGS = {
  XBT: "XBT is the old exchange code for Bitcoin",
  SATS: "sats are the smallest units of Bitcoin",
  HODL: "HODL is crypto slang for holding through dips",
  WAGMI: "WAGMI means \u201cwe're all gonna make it\u201d",
  NGMI: "NGMI means \u201cnot gonna make it\u201d",
  DYOR: "DYOR means \u201cdo your own research\u201d",
  GM: "GM is the crypto \u201cgood morning\u201d greeting",
};

// Every piece of text that explains what the coin is about, with where it came from.
export function narrativeSources(d) {
  const s = d.social || {};
  const out = [];
  if (s.xPost?.text) out.push({ source: "X post", text: s.xPost.text, author: s.xPost.author || "" });
  if (s.description) out.push({ source: "Token description", text: s.description });
  if (s.website?.description) out.push({ source: "Website", text: s.website.description });
  else if (s.website?.title) out.push({ source: "Website", text: s.website.title });
  if (s.telegram?.description) out.push({ source: "Telegram", text: s.telegram.description });
  return out;
}

export function detectNarrative(d) {
  const s = d.social || {};
  const sources = narrativeSources(d);
  const text = [d.name, d.symbol, ...sources.map((x) => x.text), s.ai?.narrative]
    .filter(Boolean).join(" ").toLowerCase();
  const tags = NARRATIVES.filter(([, re]) => re.test(text)).map(([name]) => name);
  const hint = TICKER_MEANINGS[(d.symbol || "").toUpperCase()] || null;
  return {
    tags: tags.slice(0, 3),
    summary: s.ai?.narrative || sources[0]?.text || "",
    byAi: !!s.ai?.narrative,
    hint,
    sources: sources.map((x) => ({ ...x, text: x.text.slice(0, 280) })),
  };
}

const INCOME_PROMISE = /(passive income|gets? paid out|paid out to you|guaranteed|earn while you sleep|free money|without lifting a finger|daily returns?)/i;

// ---- links --------------------------------------------------------------------
export function classifyXLink(url) {
  if (!url) return null;
  let u;
  try { u = new URL(url); } catch { return { kind: "invalid" }; }
  if (!/(^|\.)(x|twitter)\.com$/.test(u.hostname)) return { kind: "other" };
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.includes("status")) return { kind: "post", username: parts[0] === "i" ? null : parts[0] };
  if (parts[0] === "i" && parts[1] === "communities") return { kind: "community" };
  if (parts[0] === "search" || parts[0] === "hashtag") return { kind: "search" };
  if (parts.length === 1) return { kind: "account", username: parts[0] };
  return { kind: "other" };
}

// ---- brand copies ---------------------------------------------------------------
// Well-known companies and products. A coin using one of these names is almost
// never connected to the company.
const BRANDS = {
  amazon: "Amazon", apple: "Apple", google: "Google", alphabet: "Alphabet", microsoft: "Microsoft",
  nvidia: "Nvidia", tesla: "Tesla", spacex: "SpaceX", meta: "Meta", facebook: "Facebook",
  instagram: "Instagram", whatsapp: "WhatsApp", netflix: "Netflix", disney: "Disney", nike: "Nike",
  adidas: "Adidas", starbucks: "Starbucks", mcdonalds: "McDonald's", cocacola: "Coca-Cola",
  pepsi: "Pepsi", walmart: "Walmart", costco: "Costco", openai: "OpenAI", chatgpt: "ChatGPT",
  anthropic: "Anthropic", samsung: "Samsung", sony: "Sony", nintendo: "Nintendo", playstation: "PlayStation",
  xbox: "Xbox", youtube: "YouTube", tiktok: "TikTok", spotify: "Spotify", uber: "Uber", paypal: "PayPal",
  visa: "Visa", mastercard: "Mastercard", blackrock: "BlackRock", coinbase: "Coinbase", binance: "Binance",
  robinhood: "Robinhood", kraken: "Kraken", phantom: "Phantom", jupiter: "Jupiter", solana: "Solana",
  ferrari: "Ferrari", lamborghini: "Lamborghini", rolex: "Rolex", gucci: "Gucci", louisvuitton: "Louis Vuitton",
  redbull: "Red Bull", monster: "Monster", intel: "Intel", amd: "AMD", oracle: "Oracle", ibm: "IBM",
  palantir: "Palantir", shopify: "Shopify", twitch: "Twitch", discord: "Discord", telegram: "Telegram",
  reddit: "Reddit", linkedin: "LinkedIn", snapchat: "Snapchat", airbnb: "Airbnb", boeing: "Boeing",
};

export function brandCopy(d) {
  const text = `${d.name || ""} ${d.symbol || ""}`.toLowerCase();
  const squashed = text.replace(/[^a-z]/g, " ");
  for (const [key, label] of Object.entries(BRANDS)) {
    const joined = squashed.replace(/\s+/g, "");
    if (new RegExp(`\\b${key}\\b`).test(squashed) || joined === key) return label;
  }
  return null;
}

// ---- 1) linked socials, website, telegram, X account --------------------------
export function checkSocials(d, newResult, { CRITICAL, HIGH, WATCH }) {
  const r = newResult("Socials");
  const s = d.social;
  const brand = brandCopy(d);
  if (brand) {
    r.lines.push(`Uses the name of ${brand}`);
    r.banner(HIGH, `Uses ${brand}'s name`,
      `This coin isn't connected to ${brand} unless ${brand} itself says so. Brand copies are a common trap for new traders.`,
      "brand-copy");
  }
  if (!s) {
    if (brand) r.risk = 0.6;
    else r.lines.push("Social data unavailable");
    return r;
  }
  const links = s.links || {};
  let risk = brand ? 0.6 : 0;

  if (narrativeSources(d).some((x) => INCOME_PROMISE.test(x.text))) {
    risk = Math.max(risk, 0.3);
    r.lines.push("The project promises holders an income");
    r.banner(WATCH, "Promises you'll earn by holding",
      "Reward promises don't make a coin trustworthy. Many reward tokens stop paying or rug. Check where the rewards actually come from.",
      "income-promise");
  }

  if (!links.twitter && !links.telegram && !links.website) {
    r.risk = Math.max(risk, 0.4);
    r.lines.push("No X, Telegram or website linked");
    r.banner(WATCH, "No socials linked",
      "There's no official place to check who's behind this coin.", "no-socials");
    return r;
  }

  const x = classifyXLink(links.twitter);
  if (x) {
    if (x.kind === "post") {
      r.lines.push(`X link points to a single post${x.username ? ` by @${x.username}` : ""}, not a project account`);
      r.banner(WATCH, "Based on someone else's post",
        "The X link is a post, not the project's own account. That person may have nothing to do with this coin.",
        "borrowed-post");
      risk = Math.max(risk, 0.2);
    } else if (x.kind === "community") r.lines.push("X link is a community page");
    else if (x.kind === "account") r.lines.push(`X account: @${x.username}`);
    else r.lines.push("X link doesn't point to an account");
  } else r.lines.push("No X linked");

  const a = s.xAccount;
  if (a?.createdTs && d.nowTs) {
    const ageDays = (d.nowTs - a.createdTs) / DAY;
    r.lines.push(`@${a.username} is ${Math.floor(ageDays)} days old with ${a.followers != null ? a.followers.toLocaleString("en-US") : "unknown"} followers`);
    if (ageDays < SOCIAL_SETTINGS.newXAccountDays) {
      risk = Math.max(risk, 0.4);
      r.banner(WATCH, "Brand-new X account",
        `The project's X account was made ${Math.max(0, Math.floor(ageDays))} days ago.`, "new-x");
    }
  }

  const w = s.website;
  if (links.website && w) {
    if (w.reachable === false) {
      risk = Math.max(risk, 0.4);
      r.lines.push("Website doesn't load");
      r.banner(WATCH, "Website is down", "The linked website doesn't load.", "dead-site");
    }
    if (w.freeHost) r.lines.push(`Website is on a free host (${w.domain})`);
    else if (w.registeredTs && d.nowTs) {
      const days = Math.floor((d.nowTs - w.registeredTs) / DAY);
      r.lines.push(`Website domain registered ${days} days ago`);
      if (days < SOCIAL_SETTINGS.newDomainDays) {
        risk = Math.max(risk, 0.3);
        r.banner(WATCH, "Brand-new website",
          `The website's domain was registered ${Math.max(0, days)} days ago.`, "new-site");
      }
    }
    if (w.mentionsMint) r.lines.push("Website shows this contract address");
    const others = (w.otherMints || []).filter((m) => m !== d.mint);
    if (others.length && !w.mentionsMint) {
      risk = Math.max(risk, 0.9);
      r.banner(CRITICAL, "Website shows a different contract",
        "The linked website lists another coin's address. This may be a copycat using a real project's links.",
        "copycat");
    }
  } else if (!links.website) r.lines.push("No website linked");

  const t = s.telegram;
  if (links.telegram && t) {
    if (t.kind === "missing") {
      risk = Math.max(risk, 0.3);
      r.lines.push("Telegram link doesn't lead to a group or channel");
    } else if (t.kind === "user") r.lines.push("Telegram link is a personal account, not a group");
    else r.lines.push(`Telegram ${t.kind}${t.members != null ? ` with ${t.members.toLocaleString("en-US")} members` : ""}`);
  }

  r.risk = risk;
  return r;
}

// ---- 2) what people are posting --------------------------------------------------
const HYPE = [/\b(gem|moon|mooning|100x|1000x|send it|sending|lfg|wagmi|bullish|next big|don'?t miss|early|ape in|aped)\b/, /🚀|💎|🔥/];
const NEGATIVE = [/\b(rug|rugged|rugpull|scam|scammer|honeypot|avoid|stay away|dump|dumping|dumped|dead|exit liquidity|cabal|bundle|bundled|jeet|dev sold|fake)\b/];
const HATE = [/\b(trash|garbage|clown|clowns|idiot|idiots|stupid|losers?|ngmi|kys)\b/, /🤡|🗑/];
const EVIDENCE = [
  /(solscan|bubblemaps|dexscreener|gmgn|birdeye|photon|axiom)\.\w+/i,
  /[1-9A-HJ-NP-Za-km-z]{32,44}/,
  /\b\d{1,3}(\.\d+)?\s?%/,
];

export function labelPost(text) {
  const t = text || "";
  const lower = t.toLowerCase();
  const neg = has(lower, NEGATIVE);
  const hate = has(lower, HATE);
  const proof = EVIDENCE.filter((re) => re.test(t)).length >= 1 && /\b(wallet|holds?|supply|dev|bundle|sold|bubble)/i.test(t);
  if (neg && proof) return "warning";
  if (hate && !proof) return "hate";
  if (neg) return "fud";
  if (has(lower, HYPE)) return "hype";
  return "neutral";
}

function farmerScore(author, postsByAuthor, nowTs) {
  let score = 0;
  const reasons = [];
  if (author.createdTs && nowTs && (nowTs - author.createdTs) / DAY < SOCIAL_SETTINGS.farmerAgeDays) { score++; reasons.push("new account"); }
  if (author.followers != null && author.followers < SOCIAL_SETTINGS.farmerFollowers) { score++; reasons.push("few followers"); }
  if (author.following > 500 && author.following > 10 * (author.followers || 0)) { score++; reasons.push("follows far more than follow back"); }
  if (!author.description) { score += 0.5; reasons.push("empty bio"); }
  if (postsByAuthor >= 3) { score++; reasons.push("posted about it many times"); }
  return { score, reasons };
}

export function analyzePosts(d) {
  const posts = d.social?.posts || [];
  const ai = d.social?.ai;
  const byAuthor = new Map();
  for (const p of posts) byAuthor.set(p.author?.id, (byAuthor.get(p.author?.id) || 0) + 1);

  // copy-paste detection across different authors
  const bags = posts.map((p) => words(p.text));
  const dupAuthors = new Set();
  const dupPosts = new Set();
  for (let i = 0; i < posts.length; i++)
    for (let j = i + 1; j < posts.length; j++) {
      if (posts[i].author?.id === posts[j].author?.id) continue;
      if (bags[i].size >= 5 && bags[j].size >= 5 && similarity(bags[i], bags[j]) >= SOCIAL_SETTINGS.dupSimilarity) {
        dupPosts.add(i); dupPosts.add(j);
        dupAuthors.add(posts[i].author?.id); dupAuthors.add(posts[j].author?.id);
      }
    }

  const farmed = new Set();
  const counts = { hype: 0, warning: 0, fud: 0, hate: 0, neutral: 0 };
  posts.forEach((p, i) => {
    const f = farmerScore(p.author || {}, byAuthor.get(p.author?.id) || 0, d.nowTs);
    const aiFarmed = ai?.farmed?.includes(p.id);
    if (f.score + (dupPosts.has(i) ? 1.5 : 0) >= SOCIAL_SETTINGS.farmerScore || aiFarmed) farmed.add(i);
    const label = ai?.labels?.[p.id] || labelPost(p.text);
    counts[label] = (counts[label] || 0) + 1;
  });

  // burst: biggest share of posts inside one short window
  const times = posts.map((p) => p.createdTs).filter(Boolean).sort((a, b) => a - b);
  let burst = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while (times[i] - times[j] > SOCIAL_SETTINGS.burstWindowSec) j++;
    burst = Math.max(burst, i - j + 1);
  }

  return {
    total: posts.length,
    authors: byAuthor.size,
    farmedShare: posts.length ? farmed.size / posts.length : 0,
    copyPasteAuthors: dupAuthors.size,
    burstShare: posts.length ? burst / posts.length : 0,
    counts,
    usedAi: !!ai,
  };
}

export function checkChatter(d, newResult, { HIGH, WATCH }, onchainBanners = []) {
  const r = newResult("Chatter");
  if (!d.social?.posts) {
    r.lines.push("X posts not checked (add an X API key to turn this on)");
    return r;
  }
  const a = analyzePosts(d);
  if (a.total < SOCIAL_SETTINGS.minPostsToJudge) {
    r.lines.push(`Only ${a.total} recent X posts found, not enough to judge`);
    return r;
  }
  const c = a.counts;
  r.lines.push(`${a.total} recent X posts from ${a.authors} accounts${a.usedAi ? " (sorted by AI)" : ""}`);
  r.lines.push(`Hype ${c.hype}, warnings with proof ${c.warning}, criticism without proof ${c.fud}, insults ${c.hate}, other ${c.neutral}`);
  r.lines.push(`${pct(a.farmedShare)} of posts come from farmer-like accounts`);
  if (a.copyPasteAuthors) r.lines.push(`${a.copyPasteAuthors} accounts posted near-identical text`);
  if (a.burstShare >= 0.4) r.lines.push(`${pct(a.burstShare)} of posts landed within 10 minutes`);

  let risk = 0;
  if (a.farmedShare >= 0.5) {
    risk = Math.max(risk, 0.7);
    r.banner(HIGH, "Promotion looks farmed",
      `${pct(a.farmedShare)} of posts about this coin come from new or low-follower accounts that look paid or automated.`,
      "farmed-shills");
  }
  if (a.copyPasteAuthors >= 3) {
    risk = Math.max(risk, 0.6);
    r.banner(HIGH, "Copy-paste shilling",
      `${a.copyPasteAuthors} different accounts posted almost the same text, a sign of a coordinated raid.`,
      "copy-paste");
  } else if (a.burstShare >= 0.6 && a.total >= 15) {
    risk = Math.max(risk, 0.4);
    r.banner(WATCH, "Posts came in a sudden wave",
      `${pct(a.burstShare)} of posts landed within 10 minutes, which often means a paid push.`, "raid");
  }

  const onchainBad = onchainBanners.some((b) => b.severity === "critical" || b.severity === "high");
  if (c.warning >= 2) {
    risk = Math.max(risk, 0.6);
    r.banner(HIGH, "People are posting warnings with proof",
      `${c.warning} posts warn about this coin and include on-chain evidence. Read them before buying.`,
      "warnings");
  }
  const negative = c.fud + c.hate;
  if (negative >= 3 && negative / a.total >= 0.3) {
    r.banner(WATCH,
      onchainBad ? "Criticism online matches what Lynx found" : "Criticism without proof",
      onchainBad
        ? `${negative} posts are negative, and Lynx's on-chain checks found real problems too.`
        : `${negative} posts are negative but show no evidence, and Lynx's on-chain checks didn't back them up. Could be FUD, but stay careful.`,
      "fud");
    if (onchainBad) risk = Math.max(risk, 0.5);
  }
  r.risk = risk;
  return r;
}
