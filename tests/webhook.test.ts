import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:net";
import type { Server as NetServer } from "node:net";
import type { Server as HttpServer } from "node:http";
import { startWebhook } from "../src/webhook.js";

let server: HttpServer | undefined;
const originalEnv = { ...process.env };

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((err) => err ? reject(err) : resolve()));
  server = undefined;
  process.env = { ...originalEnv };
  vi.unstubAllGlobals();
});

async function freePort(): Promise<number> {
  const socket: NetServer = createServer();
  await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  const port = address.port;
  await new Promise<void>((resolve, reject) => socket.close((err) => err ? reject(err) : resolve()));
  return port;
}

describe("Telegram webhook", () => {
  it("rejects incomplete configuration", async () => {
    process.env.TELEGRAM_WEBHOOK_PORT = "1234";
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    delete process.env.WEBHOOK_TARGET_URL;
    await expect(startWebhook()).rejects.toThrow("Webhook requires");
  });

  it("authenticates senders, deduplicates accepted updates, and retries failures", async () => {
    const port = await freePort();
    process.env.TELEGRAM_WEBHOOK_PORT = String(port);
    process.env.TELEGRAM_WEBHOOK_SECRET = "secret_123";
    process.env.TELEGRAM_WEBHOOK_ALLOWED_SENDER_IDS = "42";
    process.env.WEBHOOK_TARGET_URL = "https://target.example/hook-key";
    process.env.WEBHOOK_TARGET_HEADER = "Authorization";
    process.env.WEBHOOK_TARGET_SECRET = "Bearer test";
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", fetchMock);
    server = await startWebhook();
    const request = (body: string, secret = "secret_123") => realFetch(`http://127.0.0.1:${port}/telegram`, {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body,
    });
    expect((await request('{"update_id":1,"message":{"from":{"id":99}}}')).status).toBe(403);
    expect((await request('{"update_id":1,"message":{"from":{"id":42}}}', "wrong")).status).toBe(401);
    expect((await request('{"bad":1}')).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await request('{"update_id":1,"message":{"from":{"id":42}}}')).status).toBe(200);
    expect((await request('{"update_id":1,"message":{"from":{"id":42}}}')).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ "content-type": "application/json", Authorization: "Bearer test" });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await request('{"update_id":2,"message":{"from":{"id":42}}}')).status).toBe(502);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect((await request('{"update_id":2,"message":{"from":{"id":42}}}')).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
