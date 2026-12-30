import type { Board } from "../api/types.ts";
import { useServer } from "./api.ts";
import { useNotifications, type NotifyState } from "./notify.ts";
import { Loading, PageHead, Problem, Tag } from "./parts.tsx";

const SAYS: Record<Exclude<NotifyState, "checking">, string> = {
  "no-server": "This server has no keys for notifications yet. Run its setup script again to make them.",
  "home-screen": "On an iPhone or iPad, this works only from the Home Screen. In Safari tap Share, then Add to Home Screen. Open Bellhop from there and come back to this page.",
  unsupported: "This browser cannot get notifications.",
  denied: "Notifications from Bellhop are blocked on this device. Allow them in its settings, then open this page again.",
  off: "Notifications are off on this device.",
  on: "Notifications are on for this device.",
};

export function Notifications() {
  const { data: board, error } = useServer<Board>("/api/board");
  if (!board) return <Loading error={error} back />;
  return (
    <>
      <PageHead title="Notifications" sub="For this device only" />
      <main className="page">
        <Device pushKey={board.pushKey} />
        <section className="card" aria-label="What you hear about">
          <h3>What you hear about</h3>
          <ul className="plain-list">
            <li>Claude has a question</li>
            <li>A pull request is ready, or its checks fail</li>
            <li>A job failed or needs you</li>
            <li>The queue paused by itself, or goes on again</li>
          </ul>
          <p className="line whole">
            They reach you through the push service of your phone or browser. They name the repo, the ticket number and what happened, and never hold code, questions or answers.
          </p>
        </section>
      </main>
    </>
  );
}

function Device({ pushKey }: { pushKey: string | null }) {
  const { state, busy, error, turnOn, turnOff, test } = useNotifications(pushKey);
  if (state === "checking") return <p className="none">One moment…</p>;
  return (
    <section className="card" aria-label="This device">
      <div className="row">
        <h3>This device</h3>
        <span className="grow" />
        <Tag tone={state === "on" ? "green" : "grey"}>{state === "on" ? "On" : "Off"}</Tag>
      </div>
      <p className="line whole">{SAYS[state]}</p>
      {state === "off" && (
        <div className="chips">
          <button className="chip on" disabled={busy} onClick={turnOn}>
            Turn on
          </button>
        </div>
      )}
      {state === "on" && (
        <div className="chips">
          <button className="chip" disabled={busy} onClick={test}>
            Send a test
          </button>
          <button className="chip" disabled={busy} onClick={turnOff}>
            Turn off
          </button>
        </div>
      )}
      <Problem>{error}</Problem>
    </section>
  );
}
