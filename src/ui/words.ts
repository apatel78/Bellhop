import type { Card, CheckView, JobView, Size, Stage, StepView } from "../api/types.ts";

export const STAGES: { id: Stage; name: string; empty: string }[] = [
  { id: "planning", name: "Planning", empty: "No tickets here. Type one below, or open an issue on GitHub." },
  { id: "ready", name: "Ready", empty: "Nothing is ready to build. Give a ticket in Planning a size to move it here." },
  { id: "building", name: "Building", empty: "Nothing is being built." },
  { id: "reviewing", name: "Reviewing", empty: "Nothing is being reviewed." },
  { id: "pr", name: "PR open", empty: "No pull requests are waiting for you." },
  { id: "merged", name: "Merged", empty: "Nothing was merged in the last 7 days." },
];

export const SIZES: { id: Size; name: string; means: string }[] = [
  { id: "small", name: "Small", means: "One change you can say in a sentence" },
  { id: "medium", name: "Medium", means: "A few files" },
  { id: "large", name: "Large", means: "Several parts of the project" },
];

export const STEPS: Record<StepView["name"], string> = {
  clone: "Copy the repo",
  branch: "Start a branch",
  setup: "Set up",
  claude: "Claude works",
  check: "Run your checks",
  review: "A second look",
  pr: "Open the pull request",
};

export function checkCounts(check: CheckView): string {
  const counts = [
    check.failed ? `${check.failed} failed` : "",
    check.passed ? `${check.passed} passed` : "",
    check.skipped ? `${check.skipped} skipped` : "",
  ].filter(Boolean);
  return counts.join(", ") || (check.exitCode === 0 ? "Passed" : `Failed with exit code ${check.exitCode}`);
}

export const shortRepo = (repo: string) => repo.split("/")[1]!;

export const isActive = (job: JobView | null) => job?.state === "queued" || job?.state === "running";

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayAndTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function clock(iso: string): string {
  const date = new Date(iso);
  return date.toDateString() === new Date().toDateString() ? time.format(date) : dayAndTime.format(date);
}

export function duration(from: string, to: string | null): string {
  return span(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000);
}

export function span(exact: number): string {
  const seconds = Math.max(0, Math.round(exact));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const compact = (n: number) => new Intl.NumberFormat(undefined, { notation: "compact" }).format(n);

export type Tone = "grey" | "blue" | "green" | "amber" | "red";

export function jobTag(job: JobView): { text: string; tone: Tone } {
  switch (job.state) {
    case "queued":
      return { text: "Up next", tone: "grey" };
    case "running":
      return { text: "Working", tone: "blue" };
    case "blocked":
      if (job.requeueAt) return { text: "Waiting", tone: "grey" };
      return { text: job.question ? "Question" : "Blocked", tone: "amber" };
    case "failed":
      return { text: "Failed", tone: "red" };
    case "stopped":
      return { text: "Stopped", tone: "grey" };
    case "pr_open":
      return job.code === "CHECK_FAILED" ? { text: "Checks fail", tone: "red" } : { text: "PR open", tone: "green" };
    case "answered":
      return { text: "Answered", tone: "green" };
    case "planned":
      return { text: "Planned", tone: "green" };
  }
}

/** What to say about a job in one line. */
export function jobLine(job: JobView): string {
  if (job.requeueAt) return `Your Claude limit was reached. Starts again at ${clock(job.requeueAt)}.`;
  if (job.question) return job.question;
  if (job.state === "queued") return "Waiting its turn.";
  if (job.state === "running") return `Started ${clock(job.startedAt!)}.`;
  return job.summary ?? "";
}

/** What the review of a build leaves for the owner to know. */
function reviewNote(job: JobView | null): string {
  const review = job?.review;
  if (!review) return "";
  if (review.failure !== null) return " It was not reviewed.";
  const { length } = review.open;
  return length ? ` The review left ${length === 1 ? "one thing" : `${length} things`} open.` : "";
}

/** The one line on a ticket's card. */
export function cardLine(card: Card): string {
  const { job, pr, stage } = card;
  if (stage === "reviewing") return "A second Claude is looking at the build.";
  if (job && isActive(job)) return jobLine(job);
  if (job && stage === "pr" && ["blocked", "failed", "stopped"].includes(job.state)) return jobLine(job);
  if (stage === "pr" && !pr!.draft && job?.code === "CHECK_FAILED") return `PR #${pr!.number}: the checks fail.`;
  if (stage === "pr" && pr!.draft) return `Draft PR #${pr!.number}: the checks fail.`;
  if (stage === "pr") return `PR #${pr!.number} is ready for you.${reviewNote(job)}`;
  if (stage === "merged") return `PR #${pr!.number} is merged.`;
  return job ? jobLine(job) : "";
}

export const KINDS: Record<JobView["kind"], string> = {
  build: "Build",
  run: "Question",
  fix: "Fix",
  plan: "Plan",
};

export function pauseText(pause: { reason: string; token?: string; resumeAt?: string }): string {
  switch (pause.reason) {
    case "OWNER":
      return "You paused the queue. Nothing new starts until you resume it.";
    case "CONFIG":
      return "The server's config file says paused: true.";
    case "LOW_DISK":
      return "The server has under 5 GB of space left. The queue goes on once there is room.";
    case "AUTH_FAILED":
      return `${pause.token} refused its token, so nothing can run. Renew it on the server, then restart Bellhop.`;
    default:
      return `Your Claude limit was reached. The queue goes on at ${clock(pause.resumeAt!)}.`;
  }
}
