import type { HistoryPage, HistoryRow } from "../api/types.js";
import type { Db } from "../queue/db.js";
import type { Job } from "../queue/queue.js";
import { jobView } from "./tickets.js";

const DAY = 24 * 60 * 60 * 1000;
const JOBS_SHOWN = 50;
export const HISTORY_DAYS = [7, 30, 90];

type Row = Job & { merged: 0 | 1; fixed: 0 | 1 };

/** Plain counts of what jobs came to, by kind, model and size. */
export function history(db: Db, days: number, now: number): HistoryPage {
  const jobs = db
    .prepare<[string], Row>(
      `SELECT j.*,
         EXISTS (SELECT 1 FROM pulls p WHERE p.url = j.pr_url AND p.state = 'merged') AS merged,
         EXISTS (SELECT 1 FROM jobs f WHERE f.kind = 'fix' AND f.pr_url = j.pr_url AND f.state = 'pr_open') AS fixed
       FROM jobs j WHERE j.created_at >= ? AND j.state NOT IN ('queued','running') ORDER BY j.id DESC`,
    )
    .all(new Date(now - days * DAY).toISOString());

  const groups = new Map<string, Row[]>();
  for (const job of jobs) {
    const key = JSON.stringify([job.kind, job.model, job.kind === "run" ? null : job.size]);
    groups.set(key, [...(groups.get(key) ?? []), job]);
  }
  const rows = [...groups.values()].map((group): HistoryRow => {
    const { kind, model, size } = group[0]!;
    const count = (test: (job: Row) => boolean) => group.filter(test).length;
    const worked = group.filter((job) => job.state === "pr_open" || job.state === "answered" || job.state === "planned");
    return {
      kind, model, size: kind === "run" ? null : size,
      jobs: group.length,
      merged: kind === "build" ? count((job) => job.merged === 1) : 0,
      fixed: kind === "build" ? count((job) => job.fixed === 1) : 0,
      blocked: count((job) => job.state === "blocked"),
      failed: count((job) => job.state === "failed"),
      stopped: count((job) => job.state === "stopped"),
      seconds: median(worked.map((job) => (Date.parse(job.finished_at!) - Date.parse(job.started_at!)) / 1000)),
      tokens: median(worked.filter((job) => job.input_tokens !== null).map((job) => job.input_tokens! + (job.output_tokens ?? 0))),
    };
  });
  const order = ["build", "fix", "run", "plan"];
  rows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.jobs - a.jobs);
  return {
    days,
    rows,
    total: jobs.length,
    jobs: jobs.slice(0, JOBS_SHOWN).map((job) => ({ ...jobView(job), repo: job.repo, issue: job.issue, ask: job.ask_id, title: job.title, merged: job.merged === 1 })),
  };
}

/** The usual value: half are lower and half are higher. One stuck job does not change it, as it would an average. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return Math.round((sorted[Math.ceil(middle) - 1]! + sorted[Math.floor(middle)]!) / 2);
}
