import { useState } from "react";
import type { HistoryPage, HistoryRow } from "../api/types.ts";
import { useServer } from "./api.ts";
import { JobTag, Link, PageHead, Tag, Unreachable } from "./parts.tsx";
import { clock, compact, KINDS, shortRepo, span } from "./words.ts";

const DAYS = [7, 30, 90];

export function History() {
  const [days, setDays] = useState(30);
  const { data: page, error } = useServer<HistoryPage>(`/api/history?days=${days}`);
  const builds = page?.rows.filter((row) => row.kind === "build") ?? [];
  const others = page?.rows.filter((row) => row.kind !== "build") ?? [];
  return (
    <>
      <PageHead title="History" sub="What each job took, and how it ended" />
      <main className="page">
        <Unreachable error={page && error} />
        <nav className="chips" aria-label="How far back">
          {DAYS.map((n) => (
            <button key={n} className={n === days ? "chip on" : "chip"} aria-pressed={n === days} onClick={() => setDays(n)}>
              {n} days
            </button>
          ))}
        </nav>
        {!page && <p className="none">{error ? "Can't reach Bellhop. Is Tailscale on?" : "One moment…"}</p>}
        {page?.total === 0 && <p className="none">No jobs ended in the last {days} days.</p>}
        {builds.length > 0 && <Rows title="Builds" rows={builds} />}
        {others.length > 0 && <Rows title="Other jobs" rows={others} />}
        {page && page.jobs.length > 0 && (
          <section aria-label="Jobs">
            <h2>
              Jobs <span className="count">{page.total}</span>
            </h2>
            <ul className="card jobs">
              {page.jobs.map((job) => (
                <li key={job.id}>
                  <div className="row">
                    <Link to={job.issue === null ? `/ask/${job.ask}` : `/ticket/${job.repo}/${job.issue}`} className="grow">
                      {job.title}
                    </Link>
                    {job.merged && job.kind === "build" ? <Tag tone="green">Merged</Tag> : <JobTag job={job} />}
                  </div>
                  <p className="facts">
                    {[
                      `${KINDS[job.kind]}${job.issue === null ? "" : ` ${shortRepo(job.repo!)} #${job.issue}`}`,
                      job.model,
                      job.startedAt && job.finishedAt && span((Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000),
                      clock(job.createdAt),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </li>
              ))}
            </ul>
            {page.total > page.jobs.length && <p className="none">These are the newest {page.jobs.length}.</p>}
          </section>
        )}
      </main>
    </>
  );
}

function Rows({ title, rows }: { title: string; rows: HistoryRow[] }) {
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      <div className="needs">
        {rows.map((row) => (
          <Group key={`${row.kind} ${row.model} ${row.size}`} row={row} />
        ))}
      </div>
    </section>
  );
}

function Group({ row }: { row: HistoryRow }) {
  const counts: [number, string][] = [
    [row.merged, "merged"],
    [row.fixed, "needed a fix"],
    [row.blocked, "blocked"],
    [row.failed, "failed"],
    [row.stopped, "stopped"],
  ];
  const usual = [row.seconds !== null && span(row.seconds), row.tokens !== null && `${compact(row.tokens)} tokens`].filter(Boolean);
  return (
    <article className="card">
      <div className="row">
        <h3>{[row.kind !== "build" && KINDS[row.kind], row.model ?? "no model", row.size].filter(Boolean).join(" · ")}</h3>
        <span className="grow" />
        <span className="count">
          {row.jobs} {row.jobs === 1 ? "job" : "jobs"}
        </span>
      </div>
      <p className="line">
        {counts
          .filter(([n]) => n > 0)
          .map(([n, what]) => `${n} ${what}`)
          .join(", ") || (row.kind === "build" ? "None merged yet" : "All went well")}
      </p>
      {usual.length > 0 && <p className="facts">Usually {usual.join(" · ")}</p>}
    </article>
  );
}
