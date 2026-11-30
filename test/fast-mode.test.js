// Fast mode: server-minimum gate timing, safe retry, strict handler fallback,
// terminal destinations, shared in-flight resolves, and the quick Telegram reply.
for (const key of [
  "DATABASE_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_KEY",
  "KV_REST_API_URL", "KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN",
  "PASSLINK_PROXY_URL", "PASSLINK_FAST_MODE",
  "PASSLINK_URLSHORTX_STEP_MS", "PASSLINK_URLSHORTX_FINAL_MS", "PASSLINK_URLSHORTX_COUNTER_PAD_MS",
  "TELEGRAM_COUNTDOWN_SECONDS",
]) delete process.env[key];
process.env.PASSLINK_PROXY_AUTOHARVEST = "0";
process.env.TELEGRAM_BOT_TOKEN = "test-token-for-unit-tests";

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  URLSHORTX_TIMING, urlshortxTiming, urlshortxStepDwellMs, resolveUrlshortxFamily,
} from "../lib/handlers.js";
import { bypass, isTerminalHost } from "../lib/bypass.js";
const { runBypass } = await import("../lib/telegram.js");

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v == null) delete process.env[k]; else process.env[k] = v; }
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v == null) delete process.env[k]; else process.env[k] = v; } };
  try {
    const r = fn();
    if (r && typeof r.then === "function") return r.finally(restore);
    restore();
    return r;
  } catch (e) { restore(); throw e; }
}

test("fast timing is the default and sits just above the measured server minimums", () => {
  const t = urlshortxTiming();
  assert.equal(t.name, "fast");
  assert.equal(t.stepMs, 9700);   // 410 below ~9.2s
  assert.equal(t.finalMs, 8000);  // no seal below ~7s
  assert.equal(t.counterPadMs, 600);
  assert.ok(t.stepMs < URLSHORTX_TIMING.safe.stepMs);
  assert.ok(t.finalMs < URLSHORTX_TIMING.safe.finalMs);
});

test("PASSLINK_FAST_MODE=0 restores the safe timing; explicit overrides still win", () => {
  withEnv({ PASSLINK_FAST_MODE: "0" }, () => {
    const t = urlshortxTiming();
    assert.equal(t.name, "safe");
    assert.equal(t.stepMs, 10000);
    assert.equal(t.finalMs, 34000);
  });
  withEnv({ PASSLINK_URLSHORTX_FINAL_MS: "12000" }, () => {
    assert.equal(urlshortxTiming().finalMs, 12000);
    assert.equal(urlshortxTiming("safe").finalMs, 12000);
  });
  withEnv({ PASSLINK_URLSHORTX_STEP_MS: "999999" }, () => assert.equal(urlshortxTiming().stepMs, 25000));
});

test("dwell per page type follows the chosen profile", () => {
  const fast = urlshortxTiming("fast");
  const safe = urlshortxTiming("safe");
  const step = "<title>Step 2 of 4</title>";
  const fin = '<form id="fwd" action="https://hindisink.com/q7m4go.php"></form>';
  assert.equal(urlshortxStepDwellMs(step, fast), 9700);
  assert.equal(urlshortxStepDwellMs(fin, fast), 8000);
  assert.equal(urlshortxStepDwellMs(fin, safe), 34000);
  assert.equal(urlshortxStepDwellMs("<title>Loading…</title>", fast), 0);
});

// ---- scripted urlshortx flow -------------------------------------------------
function response({ status = 200, headers = {}, body = "", json = null }) {
  const setCookie = headers["set-cookie"] || [];
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (n) => map.get(String(n).toLowerCase()) || null, getSetCookie: () => setCookie },
    async text() { return json ? JSON.stringify(json) : body; },
    async json() { return json ?? JSON.parse(body); },
  };
}
const countdown = `<form id="go-link" action="/links/go"><input name="_method" value="POST">
<input name="_csrfToken" value="c"><input name="f1" value="t"><input name="_Token[fields]" value="x">
<input name="_Token[unlocked]" value=""></form><script>var app_vars = {"counter_value":0}; var a="/links/arm";</script>`;

function funnel({ stepStatus = 200, goJson = { status: "success", url: "https://t.me/Bot?start=1" }, sealLoc = "https://urlshortx.io/S1?t=sealed" } = {}) {
  return [
    () => response({ status: 307, headers: { location: "https://hindisink.com/q.php?id=1" } }),
    () => response({ status: 307, headers: { location: "https://hindisink.com/q.php?id=2" } }),
    () => response({ status: 200, body: '<script>window.location.href = "https://hindisink.com/";</script>' }),
    () => response({ status: 200, body: '<form id="fwd" action="https://hindisink.com/a1/"><input name="clickarlink" value="c"></form>' }),
    () => response({ status: 200, body: '<title>Step 1 of 4</title><form id="fwd" action="https://hindisink.com/a2/"><input name="rtgsafelink" value="r"></form>' }),
    () => stepStatus === 410
      ? response({ status: 410, body: "<title>Link expired</title>" })
      : response({ status: 200, body: '<title>Ready</title><form id="fwd" action="https://hindisink.com/q7m4go.php"><input name="g" value="f"></form>' }),
    ...(stepStatus === 410 ? [] : [
      () => response({ status: 302, headers: { location: sealLoc } }),
      ...(/[?&]t=/.test(sealLoc) ? [
        () => response({ status: 200, body: countdown }),
        () => response({ status: 200, json: { status: "ok" } }),
        () => response({ status: 200, json: goJson }),
      ] : []),
    ]),
  ];
}

async function runScripted(script) {
  const seen = [];
  const notes = [];
  const result = await withEnv(
    { PASSLINK_URLSHORTX_STEP_MS: "0", PASSLINK_URLSHORTX_FINAL_MS: "0", PASSLINK_URLSHORTX_COUNTER_PAD_MS: "0" },
    () => resolveUrlshortxFamily("https://urlshortx.io/S1", {
      fetchWithTimeout: async (url, opts = {}) => {
        seen.push(`${opts.method || "GET"} ${url}`);
        const step = script.shift();
        if (!step) throw new Error(`unexpected ${opts.method || "GET"} ${url}`);
        return step(url, opts);
      },
      onNote: (n) => notes.push(n),
      isBlockStatus: (s) => s === 403,
      getProxies: async () => [],
    }),
  );
  return { result, seen, notes, leftover: script.length };
}

test("a 410 'Link expired' in fast mode is redone once with the safe timing", async () => {
  const { result, notes, leftover } = await runScripted([...funnel({ stepStatus: 410 }), ...funnel()]);
  assert.equal(result, "https://t.me/Bot?start=1");
  assert.equal(leftover, 0);
  assert.ok(notes.some((n) => /redoing the flow once with the slower safe timing/.test(n)));
});

test("a seal-less return and a 'Bad Request' from /links/go also trigger the safe retry", async () => {
  let r = await runScripted([...funnel({ sealLoc: "https://urlshortx.io/S1" }), ...funnel()]);
  assert.equal(r.result, "https://t.me/Bot?start=1");
  assert.ok(r.notes.some((n) => /without a seal/.test(n)));
  r = await runScripted([...funnel({ goJson: { status: "error", message: "Bad Request." } }), ...funnel()]);
  assert.equal(r.result, "https://t.me/Bot?start=1");
});

test("the safe retry happens at most once", async () => {
  const r = await runScripted([...funnel({ stepStatus: 410 }), ...funnel({ stepStatus: 410 })]);
  assert.equal(r.result, null);
  assert.equal(r.leftover, 0);
});

test("the countdown wait counts from when the page was served, not after arm", async () => {
  // counter_value 2 + pad 0: total wait from page receipt should be ~2s, even
  // though arm itself takes 500ms.
  const slowArm = funnel().map((f, i, all) => (i === all.length - 2
    ? async () => { await new Promise((r) => setTimeout(r, 500)); return f(); }
    : i === all.length - 3 ? () => response({ status: 200, body: countdown.replace('"counter_value":0', '"counter_value":2') }) : f));
  const t0 = Date.now();
  const { result } = await runScripted(slowArm);
  const took = Date.now() - t0;
  assert.equal(result, "https://t.me/Bot?start=1");
  assert.ok(took >= 1900 && took < 2400, `took ${took}ms`);
});

// ---- bypass() level ----------------------------------------------------------
function mockFetch(routes) {
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method || "GET"} ${url}`);
    const fn = routes(String(url), init);
    if (!fn) throw new Error(`unexpected fetch ${url}`);
    return fn;
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

test("t.me / telegram.me are final: no extra GET after the redirect chain", () => {
  assert.equal(isTerminalHost("https://t.me/x"), true);
  assert.equal(isTerminalHost("https://telegram.me/x?start=1"), true);
  assert.equal(isTerminalHost("https://example.com/"), false);
});

test("a failed urlshortx gate errors instead of reporting the ad blog as the destination", async () => {
  const m = mockFetch((url) => {
    if (url.startsWith("https://urlshortx.io/")) return new Response("", { status: 307, headers: { location: "https://hindisink.com/q.php?id=1" } });
    if (url.startsWith("https://hindisink.com/q.php")) return new Response("<p>no form here</p>", { status: 200, headers: { "content-type": "text/html" } });
    if (url === "https://hindisink.com/") return new Response("<p>blog home</p>", { status: 200, headers: { "content-type": "text/html" } });
    return null;
  });
  try {
    await assert.rejects(bypass("https://urlshortx.io/Zz1", { skipCache: true }), /Couldn't extract a destination/);
    assert.ok(!m.calls.includes("GET https://hindisink.com/"), "did not walk into the blog homepage");
  } finally { m.restore(); }
});

test("concurrent resolves of the same link share one run", async () => {
  let hits = 0;
  const m = mockFetch((url) => {
    if (url === "https://short.example/abc") {
      hits++;
      return new Promise((r) => setTimeout(() => r(new Response("", { status: 302, headers: { location: "https://t.me/Final" } })), 50));
    }
    return null;
  });
  try {
    const notesB = [];
    const [a, b] = await Promise.all([
      bypass("https://short.example/abc", { skipCache: true }),
      bypass("https://short.example/abc", { skipCache: true, onNote: (n) => notesB.push(n) }),
    ]);
    assert.equal(hits, 1);
    assert.equal(a.finalUrl, "https://t.me/Final");
    assert.equal(b.finalUrl, "https://t.me/Final");
    assert.equal(b.shared, true);
    assert.ok(notesB.some((n) => /joining that run/.test(n)));
    assert.ok(!m.calls.some((c) => c.includes("t.me")), "terminal host not fetched");
    // After it settles, a new call runs again.
    await bypass("https://short.example/abc", { skipCache: true });
    assert.equal(hits, 2);
  } finally { m.restore(); }
});

// ---- Telegram ---------------------------------------------------------------
test("telegram: a quick (cached) answer is sent straight away with no placeholder", async () => {
  const sent = [];
  await runBypass(1, "https://x/y", 7, {}, {
    bypass: async () => ({ finalUrl: "https://t.me/Z", hops: 1, elapsedMs: 0, cached: true }),
    sendMessage: async (chat, text, opts) => { sent.push({ text, opts }); return { result: { message_id: 9 } }; },
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /https:\/\/t\.me\/Z/);
  assert.match(sent[0].text, /cached/);
  assert.equal(sent[0].opts.replyTo, 7);
});

test("telegram: a slow resolve gets an honest placeholder, then the reply", async () => {
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: true }), { headers: { "content-type": "application/json" } });
  try {
    await runBypass(1, "https://x/y", 7, {}, {
      bypass: () => new Promise((r) => setTimeout(() => r({ finalUrl: "https://t.me/Z", hops: 1, elapsedMs: 900 }), 900)),
      sendMessage: async (chat, text, opts) => { sent.push({ text, opts }); return { result: { message_id: 9 } }; },
    });
  } finally { globalThis.fetch = orig; }
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /about 45 seconds/);
  assert.match(sent[1].text, /https:\/\/t\.me\/Z/);
});
