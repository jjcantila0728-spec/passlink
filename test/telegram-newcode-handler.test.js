// Simulate Telegram updates through handleUpdate with a mocked Bot API.
// Env must be set before telegram.js is loaded (it reads tokens at module scope).
process.env.TELEGRAM_BOT_TOKEN = "test-token-for-unit-tests";
process.env.OWNER_TELEGRAM_IDS = "111111111";
process.env.TELEGRAM_ADMIN_CHAT_IDS = "";
for (const key of [
  "DATABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_SERVICE_KEY",
  "KV_REST_API_URL",
  "KV_REST_API_TOKEN",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
]) {
  delete process.env[key];
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { listCodes } from "../lib/auth.js";

const { handleUpdate } = await import("../lib/telegram.js");

function mockTelegramFetch(sent) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const href = String(url);
    if (!href.includes("api.telegram.org")) {
      throw new Error(`unexpected fetch: ${href}`);
    }
    const method = href.split("/").pop();
    const body = opts.body ? JSON.parse(opts.body) : {};
    sent.push({ method, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 1, username: "Pass_link_bot" } }),
    };
  };
  return () => {
    globalThis.fetch = orig;
  };
}

function privateUpdate(userId, text) {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      text,
      chat: { id: Number(userId), type: "private" },
      from: { id: Number(userId), first_name: "Test", is_bot: false },
    },
  };
}

test("non-owner /newcode through handleUpdate replies not allowed and creates no code", async () => {
  const sent = [];
  const restore = mockTelegramFetch(sent);
  const before = await listCodes();
  try {
    await handleUpdate(privateUpdate("999999999", "/newcode"));
  } finally {
    restore();
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "sendMessage");
  assert.equal(sent[0].body.text, "not allowed");
  const after = await listCodes();
  assert.equal(after.length, before.length);
});

test("private /help lists /newcode", async () => {
  const sent = [];
  const restore = mockTelegramFetch(sent);
  try {
    await handleUpdate(privateUpdate("999999999", "/help"));
  } finally {
    restore();
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /\/newcode/);
});
