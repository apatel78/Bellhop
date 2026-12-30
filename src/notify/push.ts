import { sendNotification, WebPushError } from "web-push";

/** Where a browser can be reached, as the browser itself says. */
export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** This device is gone, or has turned notifications off. */
export class Gone extends Error {}

export interface PushSender {
  /** Browsers need it to subscribe. Not a secret. */
  publicKey: string;
  send(to: Subscription, text: string): Promise<void>;
}

export interface PushKeys {
  publicKey: string;
  privateKey: string;
}

/** Push services want a way to reach whoever sends. This is the project's page, so it says nothing about the owner. */
const CONTACT = "https://github.com/apatel78/Bellhop";
const DAY_S = 24 * 60 * 60;

/** The push services of Chrome, Safari, Firefox and Edge. The server sends to no other address. */
const SERVICES = [/^fcm\.googleapis\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)+notify\.windows\.com$/];

export function isPushService(address: string): boolean {
  const url = URL.parse(address);
  return url !== null && url.protocol === "https:" && url.port === "" && !url.username && !url.password && SERVICES.some((name) => name.test(url.hostname));
}

/** Sends notifications by Web Push. The text is encrypted for the one device it goes to. */
export function webPush(keys: PushKeys): PushSender {
  return {
    publicKey: keys.publicKey,
    async send(to, text) {
      try {
        await sendNotification(to, text, { vapidDetails: { subject: CONTACT, ...keys }, TTL: DAY_S, urgency: "high", timeout: 15_000 });
      } catch (error) {
        if (!(error instanceof WebPushError)) throw error;
        if (error.statusCode === 404 || error.statusCode === 410) throw new Gone();
        // Without the address: anyone who has it could try to send there.
        throw new Error(`the push service answered ${error.statusCode}`);
      }
    },
  };
}
