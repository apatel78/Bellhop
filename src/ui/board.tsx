import { useEffect, useState } from "react";
import type { AskCard, Board as BoardData, Card, Stage } from "../api/types.ts";
import { useServer } from "./api.ts";
import { keepDevice } from "./notify.ts";
import { go, JobTag, Link, Loading, Out, Problem, Tag, Unreachable, useAct, useDraft } from "./parts.tsx";
import { cardLine, childState, clock, jobLine, pauseText, shortRepo, STAGES } from "./words.ts";

const ALL = "";
const ASKS_SHOWN = 5;

export function Board() {
  const { data: board, error } = useServer<BoardData>("/api/board");
  const [repo, setRepo] = useState(() => localStorage.getItem("repo") ?? ALL);
  const [tab, setTab] = useState<Stage>();
  const pushKey = board?.pushKey ?? null;
  useEffect(() => void keepDevice(pushKey), [pushKey]);
  if (!board) return <Loading error={error} />;

  const chosen = board.repos.includes(repo) ? repo : ALL;
  const choose = (next: string) => {
    setRepo(next);
    localStorage.setItem("repo", next);
  };
  const inRepo = (item: { repo: string | null }) => chosen === ALL || item.repo === chosen;
  const tickets = board.tickets.filter(inRepo).sort((a, b) => Number(b.needsYou) - Number(a.needsYou));
  const asks = board.asks.filter(inRepo);
  const needs = [...tickets, ...asks].filter((item) => item.needsYou);
  // On a phone one stage shows at a time: the one tapped, or else the first with something in it.
  const shown = tab ?? STAGES.find((stage) => tickets.some((t) => t.stage === stage.id))?.id ?? "planning";

  return (
    <>
      <header className="top">
        <div className="bar">
          <span className="avatar">B</span>
          <div className="grow">
            <div className="row">
              <h1>Bellhop</h1>
              <span className="grow" />
              <Link to="/history" className="head-link">
                History
              </Link>
              <Link to="/notifications" className="head-link" aria-label="Notifications">
                <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9M10 20.5a2.2 2.2 0 0 0 4 0" />
                </svg>
              </Link>
            </div>
            <label className="sub">
              At your service, {board.name} ·{" "}
              <select value={chosen} onChange={(e) => choose(e.target.value)} aria-label="Repo to show">
                <option value={ALL}>all repos</option>
                {board.repos.map((r) => (
                  <option key={r} value={r}>
                    {shortRepo(r)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
        <dl className="meters">
          <Meter name="Today" value={`${board.today.used} / ${board.today.cap}`} />
          <Meter name="Working" value={String(board.running)} />
          <Meter name="Up next" value={String(board.queued)} />
          <Meter name="Claude" {...claudeMeter(board.limit)} />
        </dl>
      </header>

      <main className="board">
        <Unreachable error={error} />
        {board.problems.map((problem) => (
          <p key={problem} className="banner bad">
            {problem}
          </p>
        ))}
        {board.orca === "down" && <p className="banner">Orca is not answering, so planning and Take over have to wait. Everything else works.</p>}
        <QueueState board={board} />

        {needs.length > 0 && (
          <section aria-label="Needs you">
            <h2>
              Needs you <span className="count hot">{needs.length}</span>
            </h2>
            <div className="needs">
              {needs.map((item) =>
                "issue" in item ? <TicketCard key={`${item.repo}#${item.issue}`} card={item} showStage /> : <Question key={item.id} ask={item} />,
              )}
            </div>
          </section>
        )}

        <nav className="tabs" aria-label="Stages">
          {STAGES.map((stage) => (
            <button key={stage.id} className={stage.id === shown ? "on" : ""} aria-pressed={stage.id === shown} onClick={() => setTab(stage.id)}>
              {stage.name} <b>{tickets.filter((t) => t.stage === stage.id).length}</b>
            </button>
          ))}
        </nav>
        <div className="columns">
          {STAGES.map((stage) => {
            const cards = tickets.filter((t) => t.stage === stage.id);
            return (
              <section key={stage.id} className={stage.id === shown ? "column shown" : "column"} aria-label={stage.name}>
                <h2>
                  {stage.name} <span className="count">{cards.length}</span>
                </h2>
                {stage.id === "planning" && board.filing.filter(inRepo).map((f) => <Filing key={f.id} filing={f} />)}
                {cards.map((card) => (
                  <TicketCard key={`${card.repo}#${card.issue}`} card={card} />
                ))}
                {cards.length === 0 && <p className="none">{stage.empty}</p>}
              </section>
            );
          })}
        </div>

        <Questions asks={asks} />
      </main>
      <Composer board={board} repo={chosen} />
    </>
  );
}

function Meter({ name, value, title }: { name: string; value: string; title?: string }) {
  return (
    <div title={title}>
      <dt>{name}</dt>
      <dd>{value}</dd>
    </div>
  );
}

/** How much of the Claude plan is left, when Claude Code has said so. */
function claudeMeter(limit: BoardData["limit"]): { value: string; title: string } {
  if (!limit || (limit.resetsAt && Date.parse(limit.resetsAt) < Date.now())) {
    return { value: "–", title: "Claude Code has not said how much of your plan is left" };
  }
  const resets = limit.resetsAt ? `, resets ${clock(limit.resetsAt)}` : "";
  const title = `As of ${clock(limit.at)}${resets}`;
  if (limit.status === "rejected") return { value: "used up", title };
  if (limit.used === null) return { value: "OK", title };
  return { value: `${Math.max(0, Math.round((1 - limit.used) * 100))}% left`, title };
}

function QueueState({ board }: { board: BoardData }) {
  const { busy, error, send } = useAct();
  const { pause } = board;
  const canResume = pause?.reason === "OWNER" || pause?.reason === "USAGE_LIMIT";
  if (!pause) {
    if (board.running + board.queued === 0) return null;
    return (
      <p className="banner">
        <span className="grow">
          {board.running ? "Bellhop is working" : "Bellhop is about to start"}
          {board.queued ? `, with ${board.queued} up next.` : "."}
        </span>
        <button disabled={busy} onClick={() => send({ kind: "pause" })}>
          Pause
        </button>
        <Problem>{error}</Problem>
      </p>
    );
  }
  return (
    <p className={pause.reason === "AUTH_FAILED" ? "banner bad" : "banner paused"}>
      <span className="grow">{pauseText(pause)}</span>
      {canResume && (
        <button disabled={busy} onClick={() => send({ kind: "resume" })}>
          {pause.reason === "OWNER" ? "Resume" : "Try now"}
        </button>
      )}
      <Problem>{error}</Problem>
    </p>
  );
}

function TicketCard({ card, showStage }: { card: Card; showStage?: boolean }) {
  const path = `/ticket/${card.repo}/${card.issue}`;
  const line = cardLine(card);
  const { busy, error, send } = useAct();
  return (
    <article className={card.needsYou ? "card hot" : "card"}>
      <div className="row">
        <span className="id split">
          <span className="repo">{shortRepo(card.repo)}</span>
          <span>&nbsp;#{card.issue}</span>
        </span>
        {card.size && <span className="size">{card.size}</span>}
        <span className="grow" />
        {showStage && <span className="size">{STAGES.find((s) => s.id === card.stage)!.name}</span>}
        {card.job && card.stage !== "merged" && card.job.state !== "pr_open" && <JobTag job={card.job} />}
      </div>
      <h3>
        <Link to={path}>{card.title}</Link>
      </h3>
      {card.from && !card.job && <p className="line">From {card.from}</p>}
      {line && <p className="line">{line}</p>}
      {card.children.length > 0 && (
        <ul className="children">
          {card.children.map((child) => {
            const { text, tone } = childState(child);
            return (
              <li key={child.issue}>
                <Link to={`/ticket/${card.repo}/${child.issue}`}>
                  <span>#{child.issue}</span> {child.title}
                </Link>
                <Tag tone={tone}>{text}</Tag>
              </li>
            );
          })}
        </ul>
      )}
      {card.stage === "planning" && !card.needsYou && (card.can.includes("plan") || card.can.includes("buildall")) && (
        <div className="chips">
          {card.can.includes("buildall") ? (
            <button className="chip on" disabled={busy} onClick={() => send({ kind: "buildall", repo: card.repo, issue: card.issue })}>
              Build all
            </button>
          ) : (
            <button className="chip on" disabled={busy} onClick={async () => (await send({ kind: "plan", repo: card.repo, issue: card.issue })) && go(path)}>
              Plan
            </button>
          )}
        </div>
      )}
      {card.stage === "ready" && card.can.includes("build") && !card.needsYou && !card.can.includes("approve") && (
        <div className="chips">
          <button className="chip on" disabled={busy} onClick={() => send({ kind: "build", repo: card.repo, issue: card.issue })}>
            Build
          </button>
        </div>
      )}
      <Problem>{error}</Problem>
      {card.stage === "pr" && card.pr && (
        <div className="chips">
          <Out to={card.pr.url} className="chip on">
            Open PR ↗
          </Out>
        </div>
      )}
    </article>
  );
}

function Question({ ask }: { ask: AskCard }) {
  return (
    <article className={ask.needsYou ? "card hot" : "card"}>
      <div className="row">
        <span className="id">{ask.repo ? shortRepo(ask.repo) : "no repo"}</span>
        <span className="grow" />
        <JobTag job={ask.job} />
      </div>
      <h3>
        <Link to={`/ask/${ask.id}`}>{ask.title}</Link>
      </h3>
      <p className="line clamp">{jobLine(ask.job)}</p>
    </article>
  );
}

function Questions({ asks }: { asks: AskCard[] }) {
  const [all, setAll] = useState(false);
  if (asks.length === 0) return null;
  return (
    <section aria-label="Questions">
      <h2>
        Questions <span className="count">{asks.length}</span>
      </h2>
      <div className="needs">
        {asks.slice(0, all ? undefined : ASKS_SHOWN).map((ask) => (
          <Question key={ask.id} ask={ask} />
        ))}
      </div>
      {!all && asks.length > ASKS_SHOWN && (
        <button className="chip" onClick={() => setAll(true)}>
          Show all {asks.length}
        </button>
      )}
    </section>
  );
}

function Filing({ filing }: { filing: BoardData["filing"][number] }) {
  const { busy, error, send } = useAct();
  return (
    <article className={filing.error ? "card hot" : "card waiting"}>
      <div className="row">
        <span className="id">{shortRepo(filing.repo)}</span>
        <span className="grow" />
        {filing.error ? <Tag tone="red">Not filed</Tag> : <Tag tone="grey">Going to GitHub</Tag>}
      </div>
      <h3>{filing.title}</h3>
      {filing.error && (
        <>
          <p className="line">{filing.error}</p>
          <div className="chips">
            {filing.job !== null && (
              <button className="chip on" disabled={busy} onClick={() => send({ kind: "refile", job: filing.job! })}>
                Try again
              </button>
            )}
            <button className="chip" disabled={busy} onClick={() => send({ kind: "dismiss", filing: filing.id })}>
              Remove
            </button>
          </div>
          <Problem>{error}</Problem>
        </>
      )}
    </article>
  );
}

const NO_REPO = "none";

function Composer({ board, repo }: { board: BoardData; repo: string }) {
  const [text, setText] = useDraft("board");
  const [picked, setPicked] = useState<string>();
  const { busy, error, send } = useAct();
  const last = picked ?? localStorage.getItem("target") ?? "";
  const target = !picked && repo ? repo : last === NO_REPO || board.repos.includes(last) ? last : board.repos[0]!;
  const ready = text.trim() !== "" && !busy;
  const hasRepo = target !== NO_REPO;

  const ask = async () => {
    const result = await send({ kind: "ask", repo: hasRepo ? target : null, text });
    if (!result) return;
    setText("");
    go(`/ask/${result.ask}`);
  };
  const file = async (then?: "build" | "plan") => {
    if (await send({ kind: "ticket", repo: target, text, ...(then ? { then } : {}) })) setText("");
  };

  return (
    <footer className="composer">
      <Problem>{error}</Problem>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="What do you need?"
        aria-label="What do you need?"
        rows={Math.min(6, Math.max(1, text.split("\n").length))}
      />
      <div className="row">
        <select
          value={target}
          onChange={(e) => {
            setPicked(e.target.value);
            localStorage.setItem("target", e.target.value);
          }}
          aria-label="Repo"
        >
          {board.repos.map((r) => (
            <option key={r} value={r}>
              {shortRepo(r)}
            </option>
          ))}
          <option value={NO_REPO}>no repo</option>
        </select>
        <span className="grow" />
        {hasRepo && (
          <button className="chip" disabled={!ready} onClick={() => file()}>
            <span className="wide">New ticket</span>
            <span className="narrow">Ticket</span>
          </button>
        )}
        {hasRepo && board.orca !== "off" && (
          <button className="chip" disabled={!ready} onClick={() => file("plan")}>
            Plan<span className="wide">&nbsp;it</span>
          </button>
        )}
        {hasRepo && (
          <button className="chip" disabled={!ready} onClick={() => file("build")}>
            Build<span className="wide">&nbsp;it</span>
          </button>
        )}
        <button className="chip on" disabled={!ready} onClick={ask}>
          Ask
        </button>
      </div>
    </footer>
  );
}
