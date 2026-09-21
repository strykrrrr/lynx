import { test } from "node:test";
import assert from "node:assert/strict";
import { judge, parseRows } from "../site/js/backtest.mjs";

test("the input list is parsed and junk lines are dropped", () => {
  const rows = parseRows(`# comment
a3W4qutoEJA4232T2gwZUfgYJTetr96pU4SJMwppump, survivor, whale sold
0xb095274743941e953c746f9c228da9c18bb6ec29, rug, LAPTOP
not-an-address, rug
Bo9jh3wsmcC2AjakLWzNmKJ3SgtZmXEcSaW7L2FAvUsU`);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].label, "survivor");
  assert.equal(rows[0].note, "whale sold");
  assert.equal(rows[2].label, "");        // no label given
});

test("results are judged against what was expected", () => {
  assert.equal(judge({ label: "rug" }, { verdict: "avoid" }), "caught");
  assert.equal(judge({ label: "rug" }, { verdict: "organic" }), "missed");
  assert.equal(judge({ label: "survivor" }, { verdict: "risky" }), "false alarm");
  assert.equal(judge({ label: "survivor" }, { verdict: "clear" }), "correct");
  assert.equal(judge({ label: "" }, { verdict: "avoid" }), "unlabelled");
  assert.equal(judge({ label: "rug" }, { error: "nope" }), "error");
});

test("a chunked scan reports when it can't run here", async () => {
  const { deepReplay } = await import("../site/js/backtest.mjs");
  const fetcher = async () => ({ ok: false, json: async () => ({ error: "Storage isn't available, so chunked scans can't run here." }) });
  const res = await deepReplay("So1", 60, { fetcher });
  assert.equal(res.unavailable, true);
  assert.match(res.error, /can't run here/);
});

test("a chunked scan surfaces a failed job", async () => {
  const { deepReplay } = await import("../site/js/backtest.mjs");
  const fetcher = async (url, opts) => {
    const body = JSON.parse(opts.body);
    return { ok: true, json: async () => (body.id
      ? { state: "failed", error: "Helius rate limit" }
      : { id: "j", state: "new" }) };
  };
  const res = await deepReplay("So1", 60, { fetcher });
  assert.match(res.error, /Helius rate limit/);
});

test("a chunked scan keeps stepping until it's done", async () => {
  const { deepReplay } = await import("../site/js/backtest.mjs");
  const states = ["collecting", "collecting", "enriching", "finishing"];
  let step = 0;
  const seen = [];
  const fetcher = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (!body.id) return { ok: true, json: async () => ({ id: "job-1", state: "new" }) };
    const state = states[step++];
    seen.push(state || "done");
    return { ok: true, json: async () => (state
      ? { state, progress: `${state} ${step}` }
      : { state: "done", result: { verdict: "avoid", score: 91 } }) };
  };
  const progress = [];
  const res = await deepReplay("So1", 60, { fetcher, onWait: (_, p) => progress.push(p) });
  assert.equal(res.score, 91);
  assert.deepEqual(seen, ["collecting", "collecting", "enriching", "finishing", "done"]);
  assert.equal(progress.length, 4);
});

test("a step that crashes is retried instead of freezing the page", async () => {
  const { deepReplay } = await import("../site/js/backtest.mjs");
  let calls = 0;
  const fetcher = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (!body.id) return { ok: true, status: 202, headers: { get: () => "application/json" }, json: async () => ({ id: "j" }) };
    calls++;
    if (calls <= 2)   // the platform killed the step: plain-text 502
      return { ok: false, status: 502, headers: { get: () => "text/plain" }, json: async () => { throw new Error("not json"); } };
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => ({ state: "done", result: { verdict: "avoid" } }) };
  };
  const messages = [];
  const res = await deepReplay("So1", 60, { fetcher, onWait: (_, m) => messages.push(m) });
  assert.equal(res.verdict, "avoid", "it recovered and finished");
  assert.ok(messages.some((m) => /retrying/.test(m)));
});

test("a step that keeps failing ends with an error, not a hang", async () => {
  const { deepReplay } = await import("../site/js/backtest.mjs");
  const fetcher = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (!body.id) return { ok: true, status: 202, headers: { get: () => "application/json" }, json: async () => ({ id: "j" }) };
    return { ok: false, status: 502, headers: { get: () => "text/plain" }, json: async () => { throw new Error("x"); } };
  };
  const started = Date.now();
  const res = await deepReplay("So1", 60, { fetcher });
  assert.match(res.error, /kept failing/);
  assert.ok(Date.now() - started < 20_000);
});
