import { createServer } from "node:http";
import type { Server } from "node:http";
import { timingSafeEqual } from "node:crypto";

const MAX_BODY = 1024 * 1024;
const MAX_DEDUPLICATED_UPDATES = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const UPDATE_EVENT_FIELDS = ["message", "edited_message", "channel_post", "edited_channel_post", "business_message", "edited_business_message", "callback_query", "inline_query", "chosen_inline_result", "shipping_query", "pre_checkout_query", "chat_member", "my_chat_member", "chat_join_request"] as const;

function parseAllowedSenderIds(): Set<number> {
  const raw = process.env.TELEGRAM_WEBHOOK_ALLOWED_SENDER_IDS;
  if (!raw) throw new Error("TELEGRAM_WEBHOOK_ALLOWED_SENDER_IDS is required for webhook mode");
  const values = raw.split(",").map((value) => value.trim());
  if (values.some((value) => !/^-?\d+$/.test(value))) throw new Error("Invalid TELEGRAM_WEBHOOK_ALLOWED_SENDER_IDS");
  const ids = values.map(Number);
  if (ids.some((id) => !Number.isSafeInteger(id))) throw new Error("Invalid TELEGRAM_WEBHOOK_ALLOWED_SENDER_IDS");
  return new Set(ids);
}

function senderIds(update: Record<string, unknown>): number[] {
  const ids: number[] = [];
  for (const field of UPDATE_EVENT_FIELDS) {
    const event = update[field];
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;
    const eventRecord = event as Record<string, unknown>;
    for (const identityField of ["from", "sender_chat"] as const) {
      const identity = eventRecord[identityField];
      if (!identity || typeof identity !== "object" || Array.isArray(identity)) continue;
      const identityRecord = identity as Record<string, unknown>;
      const id = identityRecord.id;
      if (typeof id === "number" && Number.isSafeInteger(id)) ids.push(id);
    }
  }
  return ids;
}

/** Start an opt-in loopback receiver for a generic HTTP(S) webhook target. */
export async function startWebhook(): Promise<Server | undefined> {
  const portValue = process.env.TELEGRAM_WEBHOOK_PORT;
  const telegramSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const targetValue = process.env.WEBHOOK_TARGET_URL;
  const targetHeader = process.env.WEBHOOK_TARGET_HEADER;
  const targetSecret = process.env.WEBHOOK_TARGET_SECRET;
  if (!portValue && !telegramSecret && !targetValue && !targetHeader && !targetSecret && !process.env.TELEGRAM_WEBHOOK_ALLOWED_SENDER_IDS) return undefined;
  if (!portValue || !telegramSecret || !targetValue) throw new Error("Webhook requires TELEGRAM_WEBHOOK_PORT, TELEGRAM_WEBHOOK_SECRET and WEBHOOK_TARGET_URL");
  if ((targetHeader && !targetSecret) || (!targetHeader && targetSecret)) throw new Error("WEBHOOK_TARGET_HEADER and WEBHOOK_TARGET_SECRET must be set together");
  const allowedSenderIds = parseAllowedSenderIds();
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1 || port > 65535) throw new Error("Invalid TELEGRAM_WEBHOOK_PORT");
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(telegramSecret)) throw new Error("Invalid TELEGRAM_WEBHOOK_SECRET");
  if (targetHeader && (!/^[A-Za-z0-9-]{1,128}$/.test(targetHeader) || ["host", "content-length", "content-type"].includes(targetHeader.toLowerCase()))) throw new Error("Invalid WEBHOOK_TARGET_HEADER");
  if (targetSecret && (targetSecret.length > 4096 || /[^\x20-\x7e]/.test(targetSecret))) throw new Error("Invalid WEBHOOK_TARGET_SECRET");
  let target: URL;
  try { target = new URL(targetValue); } catch { throw new Error("Invalid WEBHOOK_TARGET_URL"); }
  if (!["https:", "http:"].includes(target.protocol) || target.username || target.password) throw new Error("WEBHOOK_TARGET_URL must be HTTP(S) without userinfo");
  const expected = Buffer.from(telegramSecret);
  const delivered = new Set<number>();
  const pending = new Map<number, Promise<boolean>>();
  const remember = (updateId: number): void => {
    delivered.add(updateId);
    if (delivered.size > MAX_DEDUPLICATED_UPDATES) {
      const oldest = delivered.values().next().value;
      if (typeof oldest === "number") delivered.delete(oldest);
    }
  };
  const server = createServer(async (request, response) => {
    const supplied = request.headers["x-telegram-bot-api-secret-token"];
    const received = typeof supplied === "string" ? Buffer.from(supplied) : Buffer.alloc(0);
    if (request.method !== "POST" || request.url !== "/telegram") { response.writeHead(404).end(); return; }
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) { response.writeHead(401).end(); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > MAX_BODY) { response.writeHead(413).end(); return; }
        chunks.push(bytes);
      }
      const body = Buffer.concat(chunks);
      const parsed: unknown = JSON.parse(body.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { response.writeHead(400).end(); return; }
      const update = parsed as Record<string, unknown>;
      const updateId = update.update_id;
      if (!Number.isSafeInteger(updateId) || (updateId as number) < 0) { response.writeHead(400).end(); return; }
      if (!senderIds(update).some((id) => allowedSenderIds.has(id))) { response.writeHead(403).end(); return; }
      if (delivered.has(updateId as number)) { response.writeHead(200).end(); return; }
      const existing = pending.get(updateId as number);
      const delivery = existing ?? (async (): Promise<boolean> => {
        try {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (targetHeader && targetSecret) headers[targetHeader] = targetSecret;
          const result = await fetch(target, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
          if (!result.ok) return false;
          remember(updateId as number);
          return true;
        } catch { return false; } finally { pending.delete(updateId as number); }
      })();
      if (!existing) pending.set(updateId as number, delivery);
      response.writeHead((await delivery) ? 200 : 502).end();
    } catch { if (!response.headersSent) response.writeHead(400).end(); }
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  let resolveListening!: () => void;
  let rejectListening!: (error: Error) => void;
  const listening = new Promise<void>((resolve, reject) => { resolveListening = resolve; rejectListening = reject; });
  const onError = (error: Error): void => rejectListening(error);
  server.once("error", onError);
  server.listen(port, "127.0.0.1", () => { server.off("error", onError); resolveListening(); });
  await listening;
  return server;
}
