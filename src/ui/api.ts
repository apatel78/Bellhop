import { useEffect, useState, useSyncExternalStore } from "react";
import type { Action, ActionResult } from "../api/types.ts";

const REFRESH_MS = 30_000;
const SEND_TRIES = 3;

/** A message from the server, meant for the owner. */
export class Refused extends Error {}

// One stream tells every part of the page when to look again.
let version = 0;
const watchers = new Set<() => void>();
const changed = () => {
  version++;
  watchers.forEach((watch) => watch());
};
new EventSource("/api/events").onmessage = changed;
setInterval(changed, REFRESH_MS); // in case the stream is down
document.addEventListener("visibilitychange", () => document.hidden || changed());

const useVersion = () =>
  useSyncExternalStore(
    (watch) => {
      watchers.add(watch);
      return () => watchers.delete(watch);
    },
    () => version,
  );

export interface Loaded<T> {
  data: T | undefined;
  /** Why the newest look failed. data is then what was there before. */
  error: "unreachable" | "missing" | undefined;
}

/** Reads something from the server, and again whenever anything changes. */
export function useServer<T>(url: string): Loaded<T> {
  const now = useVersion();
  const [state, setState] = useState<Loaded<T> & { url: string }>({ url, data: undefined, error: undefined });
  useEffect(() => {
    let current = true;
    get<T>(url).then(
      (data) => current && setState({ url, data, error: undefined }),
      (error: unknown) =>
        current &&
        setState((before) => ({
          url,
          data: before.url === url ? before.data : undefined,
          error: error instanceof Refused ? "missing" : "unreachable",
        })),
    );
    return () => void (current = false);
  }, [url, now]);
  return state.url === url ? state : { data: undefined, error: undefined };
}

export async function get<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (response.status === 404) throw new Refused("Bellhop does not have that.");
  if (!response.ok) throw new Error(String(response.status));
  return (await response.json()) as T;
}

/** Presses a button on the server. If the connection drops it is sent again, and the server still acts once. */
export async function act(action: Action): Promise<ActionResult> {
  const body = JSON.stringify({ id: crypto.randomUUID(), action });
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bellhop": "1" },
        body,
      });
    } catch {
      if (attempt === SEND_TRIES) throw new Refused("Can't reach Bellhop. Is Tailscale on? Nothing was lost: try again.");
      await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      continue;
    }
    if (response.ok) {
      changed();
      return (await response.json()) as ActionResult;
    }
    const { error } = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Refused(error ?? `Bellhop said no (${response.status}).`);
  }
}
