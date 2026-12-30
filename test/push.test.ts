import { createECDH, randomBytes } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import * as library from "web-push";
import { Gone, webPush } from "../src/notify/push.js";

// The real library makes and encrypts the message. Only the last step, sending it over the internet, is pretend.
vi.mock("web-push", async (original) => ({ ...(await original<typeof library>()), sendNotification: vi.fn() }));
const send = vi.mocked(library.sendNotification);
afterEach(() => void send.mockReset());

const key = (size: number, bytes: Buffer) => Buffer.concat([Buffer.alloc(size - bytes.length), bytes]).toString("base64url");
function pair() {
  const made = createECDH("prime256v1");
  made.generateKeys();
  return { publicKey: key(65, made.getPublicKey()), privateKey: key(32, made.getPrivateKey()) };
}
const phone = { endpoint: "https://web.push.apple.com/private-address", keys: { p256dh: pair().publicKey, auth: randomBytes(16).toString("base64url") } };

test("a notification is signed and encrypted, and names no one", async () => {
  const keys = pair(); // made the way setup.sh makes them
  await webPush(keys).send(phone, "app #5");
  const details = library.generateRequestDetails(...(send.mock.calls[0] as Parameters<typeof library.generateRequestDetails>));
  expect(details.body.toString("latin1")).not.toContain("app #5");
  const token = /t=([^,]+)/.exec(String(details.headers.Authorization))![1]!;
  expect(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString())).toMatchObject({
    aud: "https://web.push.apple.com", sub: "https://github.com/apatel78/Bellhop",
  });
  expect(JSON.stringify(details.headers)).not.toContain(keys.privateKey);
});

test.each([404, 410])("%i means the device is gone", async (status) => {
  send.mockRejectedValue(new library.WebPushError("no", status, {}, "", phone.endpoint));
  await expect(webPush(pair()).send(phone, "x")).rejects.toThrow(Gone);
});

test("another refusal does not give the device's address away", async () => {
  send.mockRejectedValue(new library.WebPushError("no", 403, {}, "", phone.endpoint));
  await expect(webPush(pair()).send(phone, "x")).rejects.toThrow(/^the push service answered 403$/);
});
