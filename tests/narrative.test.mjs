import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../site/js/engine.mjs";
import { dumpingNow, clean } from "../site/js/fakes.mjs";
import { analyzeCandles } from "../site/js/chart.mjs";
import { parseOembed, metaDescription, parseTelegramPage, decodeEntities } from "../netlify/shared/social-fetch.mjs";

test("a sharp fall is reported, but a broad sell-off isn't called a rug", () => {
  const v = scan(dumpingNow());
  assert.ok(v.banners.some((x) => x.key === "dumping" || x.key === "crashed"));
  assert.ok(v.banners.some((x) => x.key === "selloff"));          // many wallets sold
  assert.notEqual(v.verdict, "organic");
  assert.notEqual(v.verdict, "avoid");                            // not a rug on the drop alone
});

test("a 50% fall over 5 minutes, not far from the all-time high, is 'dumping right now'", () => {
  const coin = clean();
  const cs = coin.candles.slice(0, -5);
  let p = cs[cs.length - 1].c;
  const top = Math.max(...cs.map((c) => c.h));
  // push price to the high first, then drop 50% over 5 candles
  cs.push({ t: cs[cs.length - 1].t + 60, o: p, h: top * 1.05, l: p, c: top * 1.05, v: 1 });
  p = top * 1.05;
  for (let i = 0; i < 5; i++) {
    const o = p, c = p * 0.87;
    cs.push({ t: cs[cs.length - 1].t + 60, o, h: o, l: c, c, v: 1 });
    p = c;
  }
  coin.candles = cs;
  const v = scan(coin);
  const b = v.banners.find((x) => x.key === "dumping");
  assert.ok(b, v.banners.map((x) => x.key).join());
  assert.notEqual(v.verdict, "organic");
});

test("dump detection ignores a normal wobble", () => {
  const cs = Array.from({ length: 30 }, (_, i) => {
    const p = 1 + 0.05 * Math.sin(i);
    return { t: i * 60, o: p, h: p * 1.02, l: p * 0.98, c: p, v: 1 };
  });
  assert.ok(analyzeCandles(cs).dropNow < 0.2);
});

test("narrative comes from the linked X post, with the ticker explained", () => {
  const n = scan(dumpingNow()).narrative;
  assert.ok(n.tags.includes("Rewards token"), n.tags.join());
  assert.ok(n.tags.includes("Big coin play"), n.tags.join());
  assert.match(n.hint, /old exchange code for Bitcoin/);
  assert.equal(n.sources[0].source, "X post");
  assert.match(n.summary, /\$XBT exists instead/);
});

test("income promises get a watch note", () => {
  const b = scan(dumpingNow()).banners.find((x) => x.key === "income-promise");
  assert.equal(b.severity, "watch");
  assert.ok(!scan(clean()).banners.some((x) => x.key === "income-promise"));
});

test("AI narrative wins when present", () => {
  const coin = dumpingNow();
  coin.social.ai = { narrative: "A Bitcoin parody that promises BTC rewards.", labels: {}, farmed: [] };
  const n = scan(coin).narrative;
  assert.equal(n.summary, "A Bitcoin parody that promises BTC rewards.");
  assert.equal(n.byAi, true);
});

test("oEmbed, meta and Telegram parsing", () => {
  const post = parseOembed({ author_name: "A", html: '<blockquote><p>Hi <a href="#">$X</a><br>there &amp; you</p>&mdash; A</blockquote>' });
  assert.equal(post.text, "Hi $X\nthere & you");
  assert.equal(parseOembed({ html: "" }), null);
  assert.equal(metaDescription('<meta name="description" content="A coin">'), "A coin");
  assert.equal(metaDescription("<html></html>"), "");
  const tg = parseTelegramPage('<div class="tgme_page_title">T</div><div class="tgme_page_extra">9 subscribers</div><div class="tgme_page_description">Hello</div>');
  assert.deepEqual(tg, { kind: "channel", members: 9, description: "Hello" });
  assert.equal(decodeEntities("&#8217;&#x2014;"), "\u2019\u2014");
});
