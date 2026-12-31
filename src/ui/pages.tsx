import { useState } from "react";
import type { AskPage, Board, Card, Size, TicketPage } from "../api/types.ts";
import { useServer } from "./api.ts";
import { Parts, PlanBox, TakeoverNote } from "./planning.tsx";
import { Link, Loading, Out, PageHead, Problem, Tag, Text, Unreachable, useAct, useDraft } from "./parts.tsx";
import { Reply, Thread } from "./thread.tsx";
import { isActive, pauseText, shortRepo, SIZES, STAGES } from "./words.ts";

const Paused = ({ board }: { board: Board | undefined }) =>
  board?.pause ? <p className="banner paused">{pauseText(board.pause)}</p> : null;

export function Ask({ id }: { id: number }) {
  const { data: page, error } = useServer<AskPage>(`/api/ask?id=${id}`);
  const { data: board } = useServer<Board>("/api/board");
  const { busy, error: refused, send } = useAct();
  if (!page) return <Loading error={error} back />;
  const { card } = page;
  const { job } = card;
  const answering = card.can.includes("answer");

  const reply = async (text: string) =>
    Boolean(await send(answering ? { kind: "answer", job: job.id, text } : { kind: "ask", repo: card.repo, ask: card.id, text }));

  return (
    <>
      <PageHead title={card.title} sub={card.repo ? `Question about ${shortRepo(card.repo)}` : "Question"} />
      <main className="page">
        <Unreachable error={error} />
        {isActive(job) && <Paused board={board} />}
        <Thread jobs={page.jobs} messages={page.messages} can={card.can} limits={board?.limits ?? { minutes: 30 }} />
        <div className="chips">
          {card.can.includes("stop") && (
            <button className="chip" disabled={busy} onClick={() => send({ kind: "stop", job: job.id })}>
              Stop
            </button>
          )}
          {card.can.includes("retry") && !answering && (
            <button className="chip on" disabled={busy} onClick={() => send({ kind: "retry", job: job.id })}>
              Try again
            </button>
          )}
        </div>
        <Problem>{refused}</Problem>
      </main>
      {!isActive(job) && (
        <footer className="composer">
          <Reply name={`ask-${id}`} hint={answering ? "Your answer" : "Ask something else about this"} button={answering ? "Answer" : "Ask"} onSend={reply} />
        </footer>
      )}
    </>
  );
}

export function Ticket({ repo, issue }: { repo: string; issue: number }) {
  const { data: page, error } = useServer<TicketPage>(`/api/ticket?repo=${encodeURIComponent(repo)}&issue=${issue}`);
  const { data: board } = useServer<Board>("/api/board");
  const { busy, error: refused, send } = useAct();
  if (!page || !board) return <Loading error={error} back />;
  const { card } = page;
  const { job, pr, can } = card;
  const stage = STAGES.find((s) => s.id === card.stage)!;
  const answering = can.includes("answer");

  return (
    <>
      <PageHead
        title={card.title}
        sub={
          <>
            {shortRepo(repo)} #{issue} · {stage.name}
            {card.parent && (
              <>
                {" "}
                · part of{" "}
                <Link to={`/ticket/${repo}/${card.parent}`} className="sub-link">
                  #{card.parent}
                </Link>
              </>
            )}
            {card.size && ` · ${card.size}`}
          </>
        }
      />
      <main className="page">
        <Unreachable error={error} />
        {isActive(job) && <Paused board={board} />}

        <article className="card">
          <div className="row">
            <span className="id">{card.from ? `From ${card.from}` : "The ticket"}</span>
            <span className="grow" />
            {card.from && (can.includes("approve") ? <Tag tone="amber">Not used</Tag> : <Tag tone="green">Allowed</Tag>)}
            <Out to={card.url} className="plain">
              GitHub ↗
            </Out>
          </div>
          {/* Other people's text is shown raw, so nothing hidden in it can be allowed by mistake. */}
          {card.from ? <pre className="raw">{`${card.title}\n\n${page.body}`.trim()}</pre> : page.body ? <Text>{page.body}</Text> : <p className="none">No description.</p>}
          {can.includes("approve") && (
            <div className="ask-first">
              <p>Someone else wrote this, so Claude won't see it unless you allow it. Read all of it first.</p>
              <button className="chip" disabled={busy} onClick={() => send({ kind: "approve", repo, issue, textHash: page.textHash })}>
                Use this text
              </button>
            </div>
          )}
        </article>

        {pr && (
          <article className="card">
            <div className="row">
              <span className="id">PR #{pr.number}</span>
              <span className="grow" />
              <Tag tone={pr.state === "merged" ? "green" : pr.state === "closed" ? "grey" : pr.draft ? "red" : "green"}>
                {pr.state === "open" && pr.draft ? "draft" : pr.state}
              </Tag>
            </div>
            <div className="chips">
              <Out to={pr.url} className={pr.state === "open" ? "chip on" : "chip"}>
                Open PR ↗
              </Out>
              {can.includes("takeover") && (
                <button className="chip" disabled={busy} onClick={() => send({ kind: "takeover", repo, issue })}>
                  Take over
                </button>
              )}
              {can.includes("handback") && (
                <button className="chip" disabled={busy} onClick={() => send({ kind: "handback", repo, issue })}>
                  Hand back
                </button>
              )}
            </div>
            {card.takeover && <TakeoverNote card={card} />}
          </article>
        )}

        {card.children.length > 0 && <Parts card={card} />}

        <Thread jobs={page.jobs} messages={page.messages} chats={page.chats} can={can} limits={board.limits} />
        {can.includes("plan") && <PlanBox card={card} />}

        {can.includes("ready") && <SizePicker card={card} onPick={(size) => send({ kind: "ready", repo, issue, size })} busy={busy} />}
        {!answering && (can.includes("build") || can.includes("retry")) && <BuildBox key={`${card.size} ${job?.id}`} card={card} board={board} />}
        <div className="chips">
          {can.includes("stop") && (
            <button className="chip" disabled={busy} onClick={() => send({ kind: "stop", job: job!.id })}>
              Stop
            </button>
          )}
          {can.includes("maketickets") && (
            <button className={job?.plan?.state === "draft" ? "chip" : "chip on"} disabled={busy} onClick={() => send({ kind: "maketickets", repo, issue })}>
              {job?.plan?.state === "draft" ? "Make them again" : "Make tickets"}
            </button>
          )}
          {can.includes("endplan") && (
            <button className="chip" disabled={busy} onClick={() => send({ kind: "endplan", repo, issue })}>
              End planning
            </button>
          )}
          {can.includes("unready") && (
            <button className="chip" disabled={busy} onClick={() => send({ kind: "unready", repo, issue })}>
              Back to Planning
            </button>
          )}
        </div>
        <Problem>{refused}</Problem>
      </main>
      {!answering && can.includes("say") && (
        <footer className="composer">
          <Reply name={`plan-${repo}-${issue}`} hint="Reply to Claude" button="Send" onSend={async (text) => Boolean(await send({ kind: "say", repo, issue, text }))} />
        </footer>
      )}
      {(answering || can.includes("fix")) && (
        <footer className="composer">
          <Reply
            name={`ticket-${repo}-${issue}`}
            hint={answering ? "Your answer" : "What should change in this PR?"}
            button={answering ? "Answer" : "Fix"}
            onSend={async (text) => Boolean(await send(answering ? { kind: "answer", job: job!.id, text } : { kind: "fix", repo, issue, text }))}
          />
        </footer>
      )}
    </>
  );
}

function SizePicker({ card, onPick, busy }: { card: Card; onPick: (size: Size) => void; busy: boolean }) {
  return (
    <section className="card" aria-label="Size">
      <h3>{card.stage === "ready" ? "Size" : "How big is it? Picking a size moves it to Ready."}</h3>
      <div className="sizes">
        {SIZES.map((size) => (
          <button
            key={size.id}
            className={card.size === size.id ? "on" : ""}
            aria-pressed={card.size === size.id}
            disabled={busy || (card.stage === "ready" && card.size === size.id)}
            onClick={() => onPick(size.id)}
          >
            <b>{size.name}</b>
            <small>{size.means}</small>
          </button>
        ))}
      </div>
    </section>
  );
}

/** Starts a build, or another try at the last job. */
function BuildBox({ card, board }: { card: Card; board: Board }) {
  const { busy, error, send } = useAct();
  const usual = board.models[card.size ?? "medium"];
  const [model, setModel] = useState(usual);
  const [text, setText] = useDraft(`build-${card.repo}-${card.issue}`);
  const again = card.can.includes("retry");
  const start = async () => {
    const more = { model, ...(text.trim() ? { text } : {}) };
    const sent = await send(again ? { kind: "retry", job: card.job!.id, ...more } : { kind: "build", repo: card.repo, issue: card.issue, ...more });
    if (sent) setText("");
  };
  return (
    <section className="card" aria-label={again ? "Try again" : "Build"}>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={card.can.includes("approve") ? "Say what to do, or allow the text above" : "Anything to add? (optional)"}
        aria-label="Anything to add?"
        rows={Math.min(6, Math.max(1, text.split("\n").length))}
      />
      <div className="row">
        <button className="chip on big" disabled={busy} onClick={start}>
          {again ? "Try again" : "Build"}
        </button>
        <label className="model">
          with{" "}
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            {board.models.choices.map((choice) => (
              <option key={choice} value={choice}>
                {choice}
                {choice === usual ? " (usual)" : ""}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Problem>{error}</Problem>
    </section>
  );
}
