import { useState } from "react";
import type { Card, ChatView, JobView, PlanView, Size } from "../api/types.ts";
import { Link, Problem, Tag, Text, useAct, useDraft } from "./parts.tsx";
import { childCount, childState, clock, count, SIZES } from "./words.ts";

/** Starts a planning chat. */
export function PlanBox({ card }: { card: Card }) {
  const { busy, error, send } = useAct();
  const [text, setText] = useDraft(`plan-start-${card.repo}-${card.issue}`);
  const start = async () => {
    if (await send({ kind: "plan", repo: card.repo, issue: card.issue, ...(text.trim() ? { text } : {}) })) setText("");
  };
  return (
    <section className="card" aria-label="Plan">
      <h3>Talk it through first?</h3>
      <p className="line whole">Claude reads the code and asks what is unclear, one question at a time. Then it writes the tickets, and you decide which to file.</p>
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Anything to start with? (optional)" aria-label="Anything to start with?" rows={Math.min(6, Math.max(1, text.split("\n").length))} />
      <button className="chip on big" disabled={busy} onClick={start}>
        Plan
      </button>
      <Problem>{error}</Problem>
    </section>
  );
}

/** A planning chat, open or over. */
export function Chat({ chat }: { chat: ChatView }) {
  const [all, setAll] = useState(false);
  const live = chat.state === "starting" || chat.state === "open";
  const shown = live || all;
  return (
    <div className="attempt">
      <p className="when">
        Planning chat · {clock(chat.startedAt)} · {chat.model}
      </p>
      {!live && chat.messages.length > 0 && (
        <button className="plain center" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Hide the chat" : `Show the chat (${count(chat.messages.length, "message")})`}
        </button>
      )}
      {shown &&
        chat.messages.map((message, i) =>
          message.from === "me" ? (
            <div key={i} className="me">
              {message.text}
            </div>
          ) : message.from === "error" ? (
            <Problem key={i}>{message.text}</Problem>
          ) : (
            <div key={i} className="them">
              <Text>{message.text}</Text>
            </div>
          ),
        )}
      {chat.outgoing && (
        <>
          <div className={chat.outgoing.failed ? "me" : "me going"}>{chat.outgoing.text}</div>
          {chat.outgoing.failed && <Problem>That did not reach Claude. Send it again.</Problem>}
        </>
      )}
      {chat.state === "starting" && <p className="none">Copying the repo and opening the chat…</p>}
      {chat.state === "open" && chat.working && <p className="none thinking">Claude is working…</p>}
      <Problem>{chat.error}</Problem>
      {chat.state === "open" && (
        <p className="none">
          The same chat is in Orca, under <code>{chat.name}</code>.
        </p>
      )}
    </div>
  );
}

type Draft = PlanView["issues"][number] & { kept: boolean };

/** What a plan came to. Nothing is on GitHub until it is filed here. */
export function PlannedTickets({ job, isLast }: { job: JobView; isLast: boolean }) {
  const { busy, error, send } = useAct();
  const { state, issues } = job.plan!;
  const [drafts, setDrafts] = useState<Draft[]>(() => issues.map((issue) => ({ ...issue, kept: true })));
  const [editing, setEditing] = useState<number>();
  const change = (key: number, next: Partial<Draft>) => setDrafts(drafts.map((one) => (one.key === key ? { ...one, ...next } : one)));
  const kept = drafts.filter((one) => one.kept);
  const complete = kept.every((one) => one.title.trim() && one.body.trim());
  const editable = state === "draft" && isLast;
  const list: Draft[] = editable ? drafts : issues.map((issue) => ({ ...issue, kept: true }));
  const file = () => send({ kind: "file", job: job.id, issues: kept.map(({ key, title, body, size }) => ({ key, title, body, size })) });

  return (
    <section className="card planned" aria-label="Planned tickets">
      <div className="row">
        <h3>{count(list.length, "ticket")}</h3>
        <span className="grow" />
        {state === "filed" ? <Tag tone="green">Filed</Tag> : state === "filing" ? <Tag tone="grey">Going to GitHub</Tag> : !editable ? <Tag tone="grey">Not filed</Tag> : <Tag tone="amber">Look them over</Tag>}
      </div>
      <ol>
        {list.map((one, i) => (
          <li key={one.key} className={one.kept ? "" : "dropped"}>
            {editing === one.key && editable ? (
              <>
                <input value={one.title} maxLength={200} onChange={(e) => change(one.key, { title: e.target.value })} aria-label="Title" />
                <textarea value={one.body} onChange={(e) => change(one.key, { body: e.target.value })} aria-label="Text" rows={12} />
                <div className="row">
                  <select value={one.size} onChange={(e) => change(one.key, { size: e.target.value as Size })} aria-label="Size">
                    {SIZES.map((size) => (
                      <option key={size.id} value={size.id}>
                        {size.name}
                      </option>
                    ))}
                  </select>
                  <span className="grow" />
                  <button className="chip on" onClick={() => setEditing(undefined)}>
                    Done
                  </button>
                </div>
              </>
            ) : (
              <>
                <details>
                  <summary>
                    <b>
                      {one.issue ? `#${one.issue}` : `${i + 1}.`} {one.title}
                    </b>
                    <small>
                      {one.size}
                      {one.dependsOn.length > 0 && ` · after ${one.dependsOn.map((key) => label(list, key)).join(", ")}`}
                    </small>
                  </summary>
                  <Text>{one.body}</Text>
                </details>
                {editable && (
                  <div className="chips">
                    {one.kept && (
                      <button className="chip" onClick={() => setEditing(one.key)}>
                        Edit
                      </button>
                    )}
                    {issues.length > 1 && (
                      <button className="chip" onClick={() => change(one.key, { kept: !one.kept })}>
                        {one.kept ? "Leave out" : "Put back"}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </li>
        ))}
      </ol>
      {editable && (
        <>
          <p className="line whole">{issues.length === 1 ? "This replaces the ticket's text on GitHub and moves it to Ready." : "They go on GitHub as parts of this ticket. Nothing is built yet."}</p>
          <button className="chip on big" disabled={busy || kept.length === 0 || !complete} onClick={file}>
            {issues.length === 1 ? "Use this" : `File ${count(kept.length, "ticket")}`}
          </button>
        </>
      )}
      <Problem>{error}</Problem>
    </section>
  );
}

function label(list: Draft[], key: number): string {
  const at = list.findIndex((one) => one.key === key);
  return list[at]?.issue ? `#${list[at].issue}` : String(at + 1);
}

/** The parts of a bigger ticket. */
export function Parts({ card }: { card: Card }) {
  const { busy, error, send } = useAct();
  const { repo, issue, children, can } = card;
  return (
    <section className="card" aria-label="Its tickets">
      <div className="row">
        <h3>Its tickets</h3>
        <span className="grow" />
        <span className="facts">{childCount(children)}</span>
      </div>
      <ul className="children">
        {children.map((child) => {
          const { text, tone } = childState(child);
          return (
            <li key={child.issue}>
              <Link to={`/ticket/${repo}/${child.issue}`}>
                <span>#{child.issue}</span> {child.title}
              </Link>
              <Tag tone={tone}>{text}</Tag>
            </li>
          );
        })}
      </ul>
      <div className="chips">
        {can.includes("buildall") && (
          <button className="chip on" disabled={busy} onClick={() => send({ kind: "buildall", repo, issue })}>
            Build all
          </button>
        )}
        {can.includes("stopall") && (
          <button className="chip" disabled={busy} onClick={() => send({ kind: "stopall", repo, issue })}>
            Stop all
          </button>
        )}
      </div>
      {can.includes("buildall") && <p className="line whole">They are built one at a time. One that needs another waits until you have merged that one.</p>}
      <Problem>{error}</Problem>
    </section>
  );
}

export function TakeoverNote({ card }: { card: Card }) {
  const { state, error } = card.takeover!;
  const notes = {
    starting: "Opening the branch in Orca…",
    open: `The branch is open in Orca, as issue-${card.issue}. Bellhop leaves it alone until you hand it back.`,
    closing: "Checking that nothing would be lost…",
    failed: "",
  };
  return (
    <>
      {notes[state] && <p className="line whole">{notes[state]}</p>}
      <Problem>{error}</Problem>
    </>
  );
}
