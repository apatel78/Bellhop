import { useEffect, useRef, useState } from "react";
import type { Can, ChatView, CheckView, JobView, LogPage, MessageView, ReviewView, StepView } from "../api/types.ts";
import { get } from "./api.ts";
import { Chat, PlannedTickets } from "./planning.tsx";
import { JobTag, Problem, Tag, Text, useAct, useDraft, useTick } from "./parts.tsx";
import { checkCounts, clock, compact, duration, KINDS, STEPS } from "./words.ts";

const LOG_REFRESH_MS = 2000;

/** Everything said, one attempt after another. */
export function Thread({
  jobs,
  messages,
  chats = [],
  can,
  limits,
}: {
  jobs: JobView[];
  messages: MessageView[];
  chats?: ChatView[];
  can: Can[];
  limits: { minutes: number };
}) {
  // Something new was said or started: show it, unless this is a first short exchange that fits anyway.
  const end = useRef<HTMLDivElement>(null);
  const chat = chats.at(-1);
  const news = `${jobs.length} ${messages.length} ${chat?.messages.length} ${chat?.outgoing?.text}`;
  const open = chat?.state === "starting" || chat?.state === "open";
  const parts = [
    ...jobs.map((job) => ({ at: job.createdAt, job, chat: undefined })),
    ...chats.map((chat) => ({ at: chat.startedAt, chat, job: undefined })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  useEffect(() => {
    if (jobs.length > 1 || (open && chat.messages.length > 1)) end.current?.scrollIntoView({ block: "end" });
  }, [news]);
  return (
    <div className="thread" ref={end}>
      {parts.map(({ job, chat }) => {
        if (chat) return <Chat key={`chat-${chat.id}`} chat={chat} />;
        const said = messages.filter((m) => m.job === job.id);
        const mine = said.filter((m) => m.from === "me");
        const theirs = said.filter((m) => m.from === "bellhop");
        const isLast = job === jobs.at(-1);
        return (
          <div key={job.id} className="attempt">
            <p className="when">
              {KINDS[job.kind]} · {clock(job.createdAt)}
              {job.model && ` · ${job.model}`}
            </p>
            {mine.map((m) => (
              <div key={m.id} className="me">
                {m.text}
              </div>
            ))}
            {theirs.map((m) => (
              <div key={m.id} className="them">
                <Text>{m.text}</Text>
              </div>
            ))}
            {isLast && can.includes("answer") && job.options.length > 0 && <Options job={job} />}
            {job.plan && <PlannedTickets job={job} isLast={isLast} />}
            {job.review && <Review review={job.review} />}
            {job.check && <Checks check={job.check} />}
            <FollowUps job={job} />
            <Progress job={job} minutes={limits.minutes} />
          </div>
        );
      })}
    </div>
  );
}

function Options({ job }: { job: JobView }) {
  const { busy, error, send } = useAct();
  return (
    <>
      <div className="chips">
        {job.options.map((text, i) => (
          <button key={text} className={i === 0 ? "chip on" : "chip"} disabled={busy} onClick={() => send({ kind: "answer", job: job.id, text })}>
            {text}
          </button>
        ))}
      </div>
      <Problem>{error}</Problem>
    </>
  );
}

function Checks({ check }: { check: CheckView }) {
  const ok = check.exitCode === 0;
  return (
    <section className="card checks" aria-label="Checks">
      <div className="row">
        <code>{check.command}</code>
        <span className="grow" />
        <Tag tone={ok ? "green" : "red"}>{ok ? "pass" : "fail"}</Tag>
      </div>
      <p className="line">
        {checkCounts(check)} · {check.seconds}s
      </p>
      {!ok && check.output && (
        <pre className="log" tabIndex={0} aria-label="What the checks said">
          {check.output}
        </pre>
      )}
    </section>
  );
}

function Review({ review }: { review: ReviewView }) {
  const { failure, fixed, open, summary, model } = review;
  const list = (title: string, items: string[]) =>
    items.length > 0 && (
      <>
        <h4>{title}</h4>
        <ul className="plain-list">
          {items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      </>
    );
  return (
    <section className="card review" aria-label="Review">
      <div className="row">
        <h3>A second look</h3>
        <span className="facts">{model}</span>
        <span className="grow" />
        {failure !== null ? <Tag tone="amber">Not reviewed</Tag> : open.length ? <Tag tone="amber">{open.length} open</Tag> : <Tag tone="green">{fixed.length ? "Fixed" : "Fine"}</Tag>}
      </div>
      <Text>{failure ?? summary}</Text>
      {list("Fixed", fixed)}
      {list("Still open", open)}
    </section>
  );
}

function FollowUps({ job }: { job: JobView }) {
  const { busy, error, send } = useAct();
  if (job.followUps.length === 0) return null;
  return (
    <section className="card" aria-label="Also noticed">
      <h3>Claude also noticed</h3>
      {job.followUps.map((found, index) => (
        <div key={index} className="follow-up">
          <details>
            <summary>{found.title}</summary>
            <Text>{found.body}</Text>
          </details>
          <button className="chip" disabled={busy || found.filed} onClick={() => send({ kind: "followup", job: job.id, index })}>
            {found.filed ? "Filed" : "File it"}
          </button>
        </div>
      ))}
      <Problem>{error}</Problem>
    </section>
  );
}

const MARKS: Record<StepView["state"], string> = { running: "•", done: "✓", failed: "✕" };

function Steps({ steps }: { steps: StepView[] }) {
  return (
    <ol className="steps">
      {steps.map((step) => (
        <li key={step.name} className={step.state}>
          <span aria-label={step.state}>{MARKS[step.state]}</span>
          {STEPS[step.name]}
          <time>{duration(step.startedAt, step.finishedAt)}</time>
        </li>
      ))}
    </ol>
  );
}

function Progress({ job, minutes }: { job: JobView; minutes: number }) {
  const [open, setOpen] = useState(false);
  const running = job.state === "running";
  useTick(running);
  const hadReview = job.steps?.some((step) => step.name === "review"); // it has time of its own
  const facts = [
    job.startedAt && `${duration(job.startedAt, job.finishedAt)}${running && !hadReview ? ` of ${minutes}m` : ""}`,
    job.turns !== null && `${job.turns} ${job.turns === 1 ? "turn" : "turns"}`,
    job.tokens !== null && `${compact(job.tokens)} tokens`,
  ].filter(Boolean);
  return (
    <div className="progress">
      <div className="row">
        <JobTag job={job} />
        <span className="facts">{facts.join(" · ")}</span>
        <span className="grow" />
        {job.startedAt && (
          <button className="plain" aria-expanded={open || running} disabled={running} onClick={() => setOpen(!open)}>
            {running ? "Live log" : open ? "Hide log" : "Show log"}
          </button>
        )}
      </div>
      {(open || running) && job.steps && job.steps.length > 0 && <Steps steps={job.steps} />}
      {(open || running) && job.startedAt && <Log job={job.id} live={running} />}
    </div>
  );
}

function Log({ job, live }: { job: number; live: boolean }) {
  const [log, setLog] = useState<LogPage>();
  const [failed, setFailed] = useState(false);
  const [stage, setStage] = useState<string>();
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      try {
        const page = await get<LogPage>(`/api/log?job=${job}`);
        if (!current) return;
        setLog(page);
        setFailed(false);
      } catch {
        if (current) setFailed(true);
      }
      if (current && live) timer = setTimeout(look, LOG_REFRESH_MS);
    };
    void look();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [job, live]);
  useEffect(() => {
    // In braces: newer browsers return a promise here, which React would take for a clean-up function.
    box.current?.scrollTo(0, box.current.scrollHeight);
  }, [log, stage]);

  if (failed && !log) return <p className="none">The log could not be loaded.</p>;
  if (!log) return null;
  if (log.expired) return <p className="none">This log has expired. Logs are kept for 14 days.</p>;
  const stages = [...new Set(log.lines.map((line) => line.stage))].filter((name) => name in STEPS);
  const lines = stage ? log.lines.filter((line) => line.stage === stage) : log.lines;
  return (
    <>
      {stages.length > 1 && (
        <div className="chips stages" role="group" aria-label="Show in the log">
          {[undefined, ...stages].map((name) => (
            <button key={name ?? "all"} className={name === stage ? "chip on" : "chip"} aria-pressed={name === stage} onClick={() => setStage(name)}>
              {name ?? "all"}
            </button>
          ))}
        </div>
      )}
      <pre className="log" ref={box} tabIndex={0} aria-label="Run log">
        {lines.map((line, i) => (
          <span key={i} className={/fail|error|stopped|out of time/i.test(line.message) ? "bad" : ""}>
            <i>{new Date(line.at).toLocaleTimeString(undefined, { hour12: false })}</i> <b>{line.stage.padEnd(6)}</b> {line.message}
            {"\n"}
          </span>
        ))}
      </pre>
    </>
  );
}

/** The box at the bottom of a conversation. */
export function Reply({
  name,
  hint,
  button,
  onSend,
}: {
  name: string;
  hint: string;
  button: string;
  /** Returns whether it was accepted */
  onSend: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useDraft(name);
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    if (await onSend(text)) setText("");
    setBusy(false);
  };
  return (
    <div className="reply">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={hint}
        aria-label={hint}
        rows={Math.min(6, Math.max(1, text.split("\n").length))}
      />
      <button className="chip on" disabled={busy || text.trim() === ""} onClick={send}>
        {button}
      </button>
    </div>
  );
}
