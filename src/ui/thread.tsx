import { useEffect, useRef, useState } from "react";
import type { Can, JobView, LogPage, MessageView } from "../api/types.ts";
import { get } from "./api.ts";
import { JobTag, Problem, Text, useAct, useDraft, useTick } from "./parts.tsx";
import { clock, duration, KINDS } from "./words.ts";

const LOG_REFRESH_MS = 2000;

/** Everything said, one attempt after another. */
export function Thread({ jobs, messages, can, limits }: { jobs: JobView[]; messages: MessageView[]; can: Can[]; limits: { minutes: number } }) {
  // Something new was said or started: show it, unless this is a first short exchange that fits anyway.
  const end = useRef<HTMLDivElement>(null);
  const news = `${jobs.length} ${messages.length}`;
  useEffect(() => {
    if (jobs.length > 1) end.current?.scrollIntoView({ block: "end" });
  }, [news]);
  return (
    <div className="thread" ref={end}>
      {jobs.map((job) => {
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

function Progress({ job, minutes }: { job: JobView; minutes: number }) {
  const [open, setOpen] = useState(false);
  const running = job.state === "running";
  useTick(running);
  const facts = [
    job.startedAt && `${duration(job.startedAt, job.finishedAt)}${running ? ` of ${minutes}m` : ""}`,
    job.turns !== null && `${job.turns} ${job.turns === 1 ? "turn" : "turns"}`,
    job.tokens !== null && `${new Intl.NumberFormat(undefined, { notation: "compact" }).format(job.tokens)} tokens`,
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
      {(open || running) && job.startedAt && <Log job={job.id} live={running} />}
    </div>
  );
}

function Log({ job, live }: { job: number; live: boolean }) {
  const [log, setLog] = useState<LogPage>();
  const [failed, setFailed] = useState(false);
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
  }, [log]);

  if (failed && !log) return <p className="none">The log could not be loaded.</p>;
  if (!log) return null;
  if (log.expired) return <p className="none">This log has expired. Logs are kept for 14 days.</p>;
  return (
    <pre className="log" ref={box} tabIndex={0} aria-label="Run log">
      {log.lines.map((line, i) => (
        <span key={i} className={/fail|error|stopped|out of time/i.test(line.message) ? "bad" : ""}>
          <i>{new Date(line.at).toLocaleTimeString(undefined, { hour12: false })}</i> <b>{line.stage.padEnd(6)}</b> {line.message}
          {"\n"}
        </span>
      ))}
    </pre>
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
