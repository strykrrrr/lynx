import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { slowRug, clean, copycat, devExited } from "../site/js/fakes.mjs";
import { classifyXLink, labelPost } from "../site/js/social.mjs";
import { parseTelegramPage, parseXSearch, mergeLinks } from "../netlify/shared/social-fetch.mjs";

const titles = (coin) => scan(coin).banners.map((b) => b.title);

test("X link types", () => {
  assert.equal(classifyXLink("https://x.com/lynx").kind, "account");
  assert.equal(classifyXLink("https://twitter.com/bob/status/123").kind, "post");
  assert.equal(classifyXLink("https://x.com/i/communities/123").kind, "community");
  assert.equal(classifyXLink("not a url").kind, "invalid");
});

test("post labels", () => {
  assert.equal(labelPost("to the moon 🚀 100x gem"), "hype");
  assert.equal(labelPost("scam, stay away"), "fud");
  assert.equal(labelPost("you are all clowns"), "hate");
  assert.equal(labelPost("dev bundle holds 18% of supply, see bubblemaps.io"), "warning");
  assert.equal(labelPost("nice art"), "neutral");
});

test("raided coin: farmed, copy-paste, warnings with proof, new X account", () => {
  const t = titles(slowRug());
  for (const x of ["Promotion looks farmed", "Copy-paste shilling", "People are posting warnings with proof", "Brand-new X account"])
    assert.ok(t.includes(x), x);
});

test("baseless criticism on a clean coin is called out, verdict stays positive", () => {
  const v = scan(clean());
  assert.ok(v.banners.some((b) => b.title === "Criticism without proof"));
  assert.equal(v.verdict, "organic");
});

test("copycat website is critical", () => {
  const v = scan(copycat());
  assert.ok(v.banners.some((b) => b.title === "Website shows a different contract" && b.severity === "critical"));
  assert.equal(v.verdict, "avoid");
});

test("borrowed post is flagged but not fatal", () => {
  const v = scan(devExited());
  assert.ok(v.banners.some((b) => b.title === "Based on someone else's post"));
  assert.notEqual(v.verdict, "avoid");
});

test("no socials at all is a watch note", () => {
  const coin = clean();
  coin.social = { links: {} };
  assert.ok(titles(coin).includes("No socials linked"));
});

test("narrative tags", () => {
  assert.deepEqual(scan(clean()).narrative.tags, ["AI and agents"]);
  assert.deepEqual(scan(slowRug()).narrative.tags, ["Animals"]);
});

test("without an X key, chatter isn't scored", () => {
  const coin = clean();
  coin.social.posts = null;
  const c = scan(coin).checks.find((x) => x.name === "Chatter");
  assert.equal(c.risk, null);
});

test("telegram page parsing", () => {
  const page = (extra) => `<div class="tgme_page_title">X</div><div class="tgme_page_extra">${extra}</div>`;
  assert.deepEqual(parseTelegramPage(page("12 345 members, 400 online")), { kind: "group", members: 12345 });
  assert.deepEqual(parseTelegramPage(page("9,001 subscribers")), { kind: "channel", members: 9001 });
  assert.equal(parseTelegramPage(page("@someone")).kind, "user");
  assert.equal(parseTelegramPage("<html>nothing</html>").kind, "missing");
});

test("X search parsing joins authors", () => {
  const posts = parseXSearch({
    data: [{ id: "1", text: "hi", author_id: "9", created_at: "2026-09-01T00:00:00Z" }],
    includes: { users: [{ id: "9", username: "a", created_at: "2026-08-01T00:00:00Z",
      public_metrics: { followers_count: 5, following_count: 900 }, description: "" }] },
  });
  assert.equal(posts[0].author.username, "a");
  assert.equal(posts[0].author.followers, 5);
  assert.ok(posts[0].createdTs > 0);
});

test("links merge metadata with DEX Screener", () => {
  const links = mergeLinks({ twitter: null, telegram: "https://t.me/a", website: null },
    { socials: [{ type: "twitter", url: "https://x.com/a" }], websites: [{ url: "https://a.xyz" }] });
  assert.deepEqual(links, { twitter: "https://x.com/a", telegram: "https://t.me/a", website: "https://a.xyz" });
});

test("gatherSocial with mocked metadata, website, Telegram, X and AI", async () => {
  const { gatherSocial } = await import("../netlify/shared/social-fetch.mjs");
  const MINT = "Mock1111111111111111111111111111111111pump";
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const html = (b) => new Response(b, { status: 200, headers: { "content-type": "text/html" } });
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    seen.push(u.split("?")[0]);
    if (u.includes("helius-rpc")) return json({ result: { content: { json_uri: "https://ipfs.io/ipfs/meta", metadata: { description: "" } } } });
    if (u.startsWith("https://ipfs.io")) return json({ description: "an ai frog", twitter: "https://x.com/mockcoin", telegram: "https://t.me/mockcoin", website: "https://mockcoin.xyz" });
    if (u.startsWith("https://mockcoin.xyz")) return html(`<title>Mock Coin</title> CA: ${MINT}`);
    if (u.includes("rdap.org")) return json({ events: [{ eventAction: "registration", eventDate: new Date(Date.now() - 2 * 864e5).toISOString() }] });
    if (u.startsWith("https://t.me/")) return html(`<div class="tgme_page_title">Mock</div><div class="tgme_page_extra">321 members</div>`);
    if (u.includes("/users/by/username/")) return json({ data: { username: "mockcoin", created_at: "2026-09-10T00:00:00Z", public_metrics: { followers_count: 50, following_count: 1 } } });
    if (u.includes("/tweets/search/recent")) {
      assert.ok(decodeURIComponent(u.replace(/\+/g, " ")).includes(`(${MINT} OR @mockcoin) -is:retweet`));
      return json({
        data: Array.from({ length: 10 }, (_, i) => ({ id: String(i), text: `post ${i}`, author_id: "a" + i, created_at: "2026-09-15T00:00:00Z" })),
        includes: { users: Array.from({ length: 10 }, (_, i) => ({ id: "a" + i, username: "u" + i, created_at: "2020-01-01T00:00:00Z", public_metrics: { followers_count: 1000, following_count: 10 }, description: "hi" })) },
      });
    }
    if (u.includes("api.anthropic.com")) {
      assert.equal(JSON.parse(opts.body).model, "claude-haiku-4-5-20251001");
      return json({ content: [{ type: "text", text: '{"labels":{"0":"warning","1":"hype","2":"bogus"},"farmed":["3"],"narrative":"An AI frog meme."}' }] });
    }
    throw new Error("unexpected " + u);
  };
  const s = await gatherSocial({ mint: MINT, name: "Mock", symbol: "MOCK", dexInfo: null,
    env: { HELIUS_API_KEY: "h", X_BEARER_TOKEN: "x", ANTHROPIC_API_KEY: "a" } });
  assert.equal(s.links.twitter, "https://x.com/mockcoin");
  assert.equal(s.website.title, "Mock Coin");
  assert.equal(s.website.mentionsMint, true);
  assert.ok(s.website.registeredTs > 0);
  assert.deepEqual(s.telegram, { name: "mockcoin", kind: "group", members: 321 });
  assert.equal(s.xAccount.followers, 50);
  assert.equal(s.posts.length, 10);
  assert.deepEqual(s.ai.labels, { 0: "warning", 1: "hype" });   // unknown labels dropped
  assert.equal(s.ai.narrative, "An AI frog meme.");

  // cached: no new requests the second time
  const before = seen.length;
  await gatherSocial({ mint: MINT, name: "Mock", symbol: "MOCK", dexInfo: null, env: { HELIUS_API_KEY: "h", X_BEARER_TOKEN: "x" } });
  assert.equal(seen.length, before);
});

test("blocks internal website addresses", async () => {
  const { checkWebsite } = await import("../netlify/shared/social-fetch.mjs");
  for (const bad of ["http://localhost/x", "http://169.254.169.254/latest", "file:///etc/passwd"]) {
    const w = await checkWebsite(bad, "M");
    assert.equal(w.reachable, false, bad);
  }
});
