// Owner-only Telegram commands for website access codes.
// OWNER_TELEGRAM_IDS is a comma-separated list of numeric Telegram user IDs.
// The command is fail-closed: an empty list means nobody is an owner.

import { generateCodes } from "./auth.js";

const NOT_ALLOWED = "not allowed";
const LABEL_TZ = "America/Los_Angeles";

export function parseOwnerIds(raw) {
  return new Set(
    String(raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function isOwner(userId, ownerIdsRaw = process.env.OWNER_TELEGRAM_IDS) {
  const id = userId == null ? "" : String(userId);
  return id !== "" && parseOwnerIds(ownerIdsRaw).has(id);
}

export function ownerCodeLabel(now = new Date(), timeZone = LABEL_TZ) {
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return `jj-telegram-${ymd}`;
}

export function formatExpiry(expiresAt, timeZone = LABEL_TZ) {
  if (!expiresAt) return "30 days";
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(expiresAt));
  return `${when} PT`;
}

/**
 * Handle /newcode. Never creates a code unless the sender is in OWNER_TELEGRAM_IDS
 * and the chat is a private chat with the bot.
 *
 * @returns {{ allowed: boolean, created: boolean, reply: string, label?: string }}
 */
export async function handleNewCodeCommand({
  userId,
  chatType = "private",
  now = new Date(),
  ownerIdsRaw = process.env.OWNER_TELEGRAM_IDS,
  createCode,
} = {}) {
  const owner = isOwner(userId, ownerIdsRaw);
  if (!owner) {
    return { allowed: false, created: false, reply: NOT_ALLOWED };
  }
  if (chatType !== "private") {
    return {
      allowed: false,
      created: false,
      reply: "Use /newcode in a private chat with the bot.",
    };
  }

  const label = ownerCodeLabel(now);
  const create =
    createCode ||
    (async ({ label: codeLabel }) => {
      const created = await generateCodes(1, 30, { label: codeLabel });
      return created[0] || null;
    });

  const entry = await create({ label });
  if (!entry?.code) {
    return {
      allowed: true,
      created: false,
      reply: "Could not create a code. Try again.",
    };
  }

  return {
    allowed: true,
    created: true,
    label,
    reply: [
      "Your PassLink access code:",
      String(entry.code),
      "",
      `Label: ${label}`,
      `Expires: ${formatExpiry(entry.expiresAt)}`,
      "Use it on the website. Don't share it in groups.",
    ].join("\n"),
  };
}
