import { BELLHOP_MARKER } from "../poller/command.js";
import type { Check, Job } from "../queue/queue.js";
import { localIso } from "../time.js";

const START = "<!-- bellhop-status -->";
const END = "<!-- /bellhop-status -->";

/** Keeps Claude's words from ending a block early, hiding text or calling another bot. */
const safe = (text: string) => text.replaceAll("<!--", "&lt;!--").replace(/@(?=claude)/gi, "");
const oneLine = (text: string) => safe(text).replace(/\s+/g, " ").trim();

const isActive = (job: Job) => job.state === "queued" || job.state === "running";
const prNumber = (job: Job) => job.pr_url?.split("/").at(-1);

function checksField(check: Check | undefined): "pass" | "fail" | "not run" {
  if (!check) return "not run";
  return check.exit_code === 0 ? "pass" : "fail";
}

function needsFromOwner(job: Job): string | undefined {
  if (job.question) return oneLine(job.question);
  if (job.trigger_id.startsWith("rebuild:")) return "Post the original command again.";
  switch (job.state) {
    case "pr_open":
      return job.code === "CHECK_FAILED"
        ? `Comment /bellhop fix <what to change> on PR #${prNumber(job)}.`
        : `Review PR #${prNumber(job)}, and merge it if it looks right.`;
    case "planned":
      return "Comment /bellhop go to build these issues.";
    case "blocked":
      if (job.requeue_at) return undefined; // it starts again by itself
      if (job.code === "USAGE_LIMIT") return "Comment /bellhop retry when your Claude limit has reset.";
      if (job.code === "DAILY_CAP") return "Comment /bellhop retry tomorrow.";
      if (job.code === "FIX_LIMIT") return `Finish PR #${prNumber(job)} by hand, or close it and build again.`;
      if (job.code === "AUTH_FAILED") return "Renew the token, restart Bellhop, then comment /bellhop retry.";
      return "Comment /bellhop retry, with notes on what to do differently.";
    case "failed":
      return "Comment /bellhop retry to try again.";
    default:
      return undefined;
  }
}

function fullSummary(job: Job): string {
  const again = job.requeue_at ? ` The job starts again by itself after ${localIso(Date.parse(job.requeue_at))}.` : "";
  return (job.summary ?? "") + again;
}

/** The machine-readable block. Field names and order must never change. */
export function statusBlock(job: Job, check: Check | undefined): string {
  const filed = (JSON.parse(job.filed_issues) as number[]).map((n) => `#${n}`).join(", ");
  // A run job's answer keeps its line breaks. Everything else is one line.
  const result = job.kind === "run" && job.state === "answered" ? safe(job.summary ?? "").trim() : oneLine(fullSummary(job));
  return [
    START,
    `Job: ${job.id}`,
    `State: ${job.state}`,
    `Issues: ${filed || "none"}`,
    `Code: ${job.code ?? "none"}`,
    `PR: ${job.pr_url ?? "none"}`,
    `Checks: ${checksField(check)}`,
    `Result: ${result || "none"}`,
    `Needs from you: ${needsFromOwner(job) ?? "none"}`,
    `Updated: ${localIso(Date.parse(job.status_updated_at))}`,
    END,
  ].join("\n");
}

/** The comment posted for each state change. */
export function stateComment(job: Job, check: Check | undefined): string {
  const lines = [`Bellhop #${job.id}: ${job.state}.`];
  if (job.state === "queued") lines.push(`This ${job.kind} job is waiting its turn.`);
  if (job.state === "running") lines.push(`Working on this ${job.kind} job now.`);
  if (job.summary) lines.push(safe(fullSummary(job)).trim());
  if (job.pr_url) lines.push(`PR: ${job.pr_url}`);
  if (check) lines.push(check.exit_code === 0 ? "The checks pass." : "The checks fail.");
  const filed = JSON.parse(job.filed_issues) as number[];
  if (filed.length > 0) lines.push(`Issues filed: ${filed.map((n) => `#${n}`).join(", ")}.`);
  if (!isActive(job)) {
    const needs = needsFromOwner(job);
    if (needs) lines.push(`What I need from you: ${needs}`);
    if (job.code && job.code !== "OK" && job.code !== "STOPPED") lines.push(`Code: ${job.code}`);
  }
  return replyComment(lines.join("\n\n"));
}

/** Marks a comment as Bellhop's own, so the poller never acts on it. */
export const replyComment = (text: string): string => `${BELLHOP_MARKER}\n${text}`;

function blockRange(body: string): [number, number] | undefined {
  const start = body.lastIndexOf(START);
  const end = body.indexOf(END, start);
  return start >= 0 && end >= 0 ? [start, end + END.length] : undefined;
}

export function findStatusBlock(body: string): string | undefined {
  const range = blockRange(body);
  return range && body.slice(...range);
}

/** Puts the block into an issue body, in place of the old one or at the end. Nothing else changes. */
export function withStatusBlock(body: string, block: string): string {
  const range = blockRange(body);
  if (range) return body.slice(0, range[0]) + block + body.slice(range[1]);
  return body ? `${body}\n\n${block}` : block;
}
