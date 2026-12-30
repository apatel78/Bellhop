import { AuthError, RateLimitError, type GitHub, type PullRequest } from "../github/client.js";
import type { Check, Review } from "../queue/queue.js";
import type { Redact } from "../log.js";

const MAX_TITLE = 256; // GitHub's limit
const MAX_COMMIT_TITLE = 72;
const NORMAL = "[bellhop] ";
const FAILING = "[bellhop][checks failing] ";
const START = "<!-- bellhop:checks -->";
const END = "<!-- /bellhop:checks -->";

/** In a public repo anyone can read these. So: never the owner's messages, Claude's questions or a command's output. */
interface Result {
  repo: string;
  issue: number;
  ticketTitle: string;
  summary: string;
  /** undefined when the repo has no check command */
  check: Check | undefined;
  /** undefined when none was wanted */
  review?: Review | undefined;
}

export const passed = (check: Check | undefined): boolean => check === undefined || check.exit_code === 0;

export function commitMessage(title: string, fallback: string, issue: number): string {
  const line = title.split(/\r?\n/)[0]!.trim() || fallback;
  const end = ` (#${issue})`;
  const room = MAX_COMMIT_TITLE - end.length;
  return `${line.length > room ? `${line.slice(0, room - 1).trimEnd()}…` : line}${end}`;
}

export function checkLine(check: Check | undefined): string {
  if (!check) return "**Checks:** not run";
  const counts = [
    check.failed ? `${check.failed} failed` : "",
    check.passed ? `${check.passed} passed` : "",
    check.skipped ? `${check.skipped} skipped` : "",
  ].filter(Boolean);
  const more = counts.length ? ` (${counts.join(", ")})` : "";
  const result = check.exit_code === 0 ? "pass" : `fail, exit code ${check.exit_code}`;
  return `**Checks:** ${result}${more}, from \`${check.command.replaceAll("`", "'").replace(/\s+/g, " ")}\``;
}

function reviewPart(review: Review | undefined): string {
  if (!review) return "";
  if (review.failure !== null) return "**Review:** Not reviewed\n\n";
  const list = (title: string, items: string[]) =>
    items.length ? `\n\n${title}:\n\n${items.map((item) => `- ${item.replace(/\s+/g, " ").trim()}`).join("\n")}` : "";
  return `**Review:** ${review.summary}${list("Fixed in the review", review.fixed)}${list("Still open", review.open)}\n\n`;
}

const checksPart = (check: Check | undefined) => `${START}\n${checkLine(check)}\n${END}`;

/** Opens and updates Bellhop's pull requests. */
export class PullRequests {
  readonly #github: GitHub;
  readonly #redact: Redact;

  constructor(github: GitHub, redact: Redact) {
    this.#github = github;
    this.#redact = redact;
  }

  async open(result: Result, branch: string, base: string): Promise<PullRequest> {
    const { repo, issue, ticketTitle, summary, check, review } = result;
    const draft = !passed(check);
    const text = {
      title: this.#title(NORMAL, ticketTitle),
      body: this.#redact(`Closes #${issue}\n\n${summary}\n\n${reviewPart(review)}${checksPart(check)}`),
      head: branch,
      base,
    };
    try {
      return await this.#github.createPullRequest(repo, { ...text, draft });
    } catch (error) {
      if (error instanceof AuthError || error instanceof RateLimitError) throw error;
      // It may have worked without its reply reaching us.
      const there = (await this.#github.listOpenPullRequests(repo)).find((pr) => pr.head.ref === branch);
      if (there) return there;
      if (!draft || (error as { status?: number }).status !== 422) throw error;
      // Private repos on GitHub Free cannot have drafts.
      return this.#github.createPullRequest(repo, { ...text, title: this.#title(FAILING, ticketTitle), draft: false });
    }
  }

  /** After a fix: adds what changed, and brings the check result and the draft state up to date. */
  async update(result: Result, number: number): Promise<PullRequest> {
    const { repo, ticketTitle, summary, check } = result;
    const pr = await this.#github.getPullRequest(repo, number);
    const ok = passed(check);
    let marked = true;
    if ((pr.draft ?? false) === ok) {
      try {
        await this.#github.setDraft(pr, !ok);
      } catch (error) {
        if (error instanceof AuthError || error instanceof RateLimitError) throw error;
        marked = false;
      }
    }
    // The owner may have changed the title or text on GitHub. Only Bellhop's own parts are replaced.
    let { title } = pr;
    if (ok && title.startsWith(FAILING)) title = NORMAL + title.slice(FAILING.length);
    if (!ok && !marked) title = this.#title(FAILING, title.startsWith(NORMAL) ? title.slice(NORMAL.length) : title || ticketTitle);
    const old = pr.body ?? "";
    const from = old.indexOf(START);
    const to = old.indexOf(END, from);
    const news = this.#redact(`**Fix:** ${summary}\n\n${checksPart(check)}`);
    const body = from >= 0 && to >= 0 ? old.slice(0, from) + news + old.slice(to + END.length) : `${old}\n\n${news}`.trim();
    await this.#github.updatePullRequest(repo, number, { title, body });
    return pr;
  }

  #title(start: string, title: string): string {
    return this.#redact(start + title).slice(0, MAX_TITLE);
  }
}
