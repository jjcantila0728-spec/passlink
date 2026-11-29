import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseOwnerIds,
  isOwner,
  ownerCodeLabel,
  handleNewCodeCommand,
} from "../lib/owner-commands.js";

test("parseOwnerIds splits, trims, and drops empties", () => {
  assert.deepEqual([...parseOwnerIds(" 111,222, 333 ")].sort(), ["111", "222", "333"]);
  assert.equal(parseOwnerIds("").size, 0);
  assert.equal(parseOwnerIds(undefined).size, 0);
});

test("isOwner is fail-closed when the list is empty", () => {
  assert.equal(isOwner("111", ""), false);
  assert.equal(isOwner("111", undefined), false);
  assert.equal(isOwner("", "111"), false);
  assert.equal(isOwner(null, "111"), false);
});

test("isOwner matches a numeric id in a comma list", () => {
  assert.equal(isOwner(111, "111,222"), true);
  assert.equal(isOwner("222", "111,222"), true);
  assert.equal(isOwner("999", "111,222"), false);
});

test("ownerCodeLabel uses America/Los_Angeles as YYYY-MM-DD", () => {
  // 2026-11-29 08:00 PT is 16:00 UTC; still Nov 29 in both zones.
  const mid = new Date("2026-11-29T16:00:00Z");
  assert.equal(ownerCodeLabel(mid), "jj-telegram-2026-11-29");
  // 2026-11-30 00:30 UTC is still Nov 29 in PT (UTC-8).
  const lateUtc = new Date("2026-11-30T00:30:00Z");
  assert.equal(ownerCodeLabel(lateUtc), "jj-telegram-2026-11-29");
});

test("non-owner /newcode is not allowed and creates nothing", async () => {
  let calls = 0;
  const result = await handleNewCodeCommand({
    userId: "999",
    ownerIdsRaw: "111,222",
    createCode: async () => {
      calls += 1;
      return { code: "should-not-be-created" };
    },
  });
  assert.equal(result.allowed, false);
  assert.equal(result.created, false);
  assert.equal(result.reply, "not allowed");
  assert.equal(calls, 0);
});

test("empty OWNER_TELEGRAM_IDS rejects everyone, including a plausible owner id", async () => {
  let calls = 0;
  const result = await handleNewCodeCommand({
    userId: "111",
    ownerIdsRaw: "",
    createCode: async () => {
      calls += 1;
      return { code: "should-not-be-created" };
    },
  });
  assert.equal(result.reply, "not allowed");
  assert.equal(result.created, false);
  assert.equal(calls, 0);
});

test("owner /newcode in a group does not create a code", async () => {
  let calls = 0;
  const result = await handleNewCodeCommand({
    userId: "111",
    chatType: "supergroup",
    ownerIdsRaw: "111",
    createCode: async () => {
      calls += 1;
      return { code: "should-not-be-created" };
    },
  });
  assert.equal(result.created, false);
  assert.equal(result.allowed, false);
  assert.match(result.reply, /private chat/i);
  assert.equal(calls, 0);
});

test("owner /newcode in a private chat creates a labeled non-admin code", async () => {
  const now = new Date("2026-11-29T16:00:00Z");
  const result = await handleNewCodeCommand({
    userId: "111",
    chatType: "private",
    now,
    ownerIdsRaw: "111",
    createCode: async ({ label }) => {
      assert.equal(label, "jj-telegram-2026-11-29");
      return {
        code: "424242",
        label,
        createdAt: now.getTime(),
        expiresAt: now.getTime() + 30 * 24 * 60 * 60 * 1000,
      };
    },
  });
  assert.equal(result.allowed, true);
  assert.equal(result.created, true);
  assert.equal(result.label, "jj-telegram-2026-11-29");
  assert.match(result.reply, /424242/);
  assert.match(result.reply, /jj-telegram-2026-11-29/);
  assert.doesNotMatch(result.reply, /admin/i);
});
