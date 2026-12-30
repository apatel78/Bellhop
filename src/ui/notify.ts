import { useCallback, useEffect, useState } from "react";
import { act } from "./api.ts";
import { go } from "./parts.tsx";

export type NotifyState = "checking" | "no-server" | "home-screen" | "unsupported" | "denied" | "off" | "on";

const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
// iPads say they are Macs, but no Mac has a touch screen.
const isApple = /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<{ open?: unknown }>) => {
    const { open } = event.data ?? {};
    if (typeof open === "string" && /^\/(?!\/)/.test(open)) go(open);
  });
}

function sameKey(subscription: PushSubscription, key: string): boolean {
  const own = subscription.options.applicationServerKey;
  if (!own) return true; // this browser does not say
  const text = btoa(String.fromCharCode(...new Uint8Array(own)));
  return text.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") === key;
}

/** This device's subscription, if it belongs to this server's keys. */
async function current(key: string): Promise<PushSubscription | undefined> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  const found = await registration?.pushManager.getSubscription();
  return found && sameKey(found, key) ? found : undefined;
}

async function tellServer(subscription: PushSubscription): Promise<void> {
  const { endpoint, keys } = subscription.toJSON();
  await act({ kind: "notify", endpoint: endpoint!, keys: { p256dh: keys!.p256dh!, auth: keys!.auth! } });
}

let told = false;
/** Once each time the app opens: a browser may have changed its address, or the server may have lost it. */
export async function keepDevice(key: string | null): Promise<void> {
  if (told || !key || !supported || Notification.permission !== "granted") return;
  told = true;
  try {
    const subscription = await current(key);
    if (subscription) await tellServer(subscription);
  } catch {
    // The next time the app opens will do.
  }
}

export function useNotifications(key: string | null) {
  const [state, setState] = useState<NotifyState>("checking");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const look = useCallback(async () => {
    if (!key) setState("no-server");
    else if (!supported) setState(isApple ? "home-screen" : "unsupported");
    else if (Notification.permission === "denied") setState("denied");
    else setState((await current(key)) ? "on" : "off");
  }, [key]);
  useEffect(() => {
    look().catch(() => setState("unsupported"));
  }, [look]);

  const during = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (problem) {
      setError((problem as Error).message);
    }
    await look().catch(() => {});
    setBusy(false);
  };

  const turnOn = () =>
    during(async () => {
      // Asked first: iPhones allow the question only right after a tap.
      if ((await Notification.requestPermission()) !== "granted") return;
      await navigator.serviceWorker.register("/sw.js");
      const registration = await navigator.serviceWorker.ready;
      const old = await registration.pushManager.getSubscription();
      if (old && !sameKey(old, key!)) await old.unsubscribe();
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key! });
      try {
        await tellServer(subscription);
      } catch (problem) {
        await subscription.unsubscribe(); // or this device would say it is on
        throw problem;
      }
    });
  const turnOff = () =>
    during(async () => {
      const subscription = await current(key!);
      if (!subscription) return;
      await act({ kind: "unnotify", endpoint: subscription.endpoint });
      await subscription.unsubscribe();
    });
  const test = () =>
    during(async () => {
      const subscription = await current(key!);
      if (subscription) await act({ kind: "testnotify", endpoint: subscription.endpoint });
    });
  return { state, busy, error, turnOn, turnOff, test };
}
