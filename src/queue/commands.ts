import type { GitHub, PullRequest } from "../github/client.js";
import type { ReplyReason, Trigger } from "../poller/poller.js";
import { findStatusBlock, statusBlock } from "../report/format.js";
import type { Config } from "../config/config.js";
import type { Job, Kind, NewJob, Queue } from "./queue.js";

const USAGE = `That isn't a command I can run here. These are the ones I know:

On an issue in a code repo:
- \`/bellhop build [notes]\`: implement it and open a PR
- \`/bellhop plan [notes]\`: split it into smaller issues
- \`/bellhop go\`: build the issues from a plan

On an issue in the inbox repo:
- \`/bellhop run [notes]\`: do the task and write back the answer
- \`/bellhop plan [notes]\`: plan work for a code repo

On either:
- \`/bellhop retry [notes]\`: rerun the last blocked, failed or stopped job
- \`/bellhop stop\`: cancel the queued or running job
- \`/bellhop status\`: repeat the current status

On an open Bellhop PR:
- \`/bellhop fix <notes>\`: add commits to it`;

const REPLIES: Record<ReplyReason, string> = {
  usage: USAGE,
  "fix-needs-notes": "Tell me what to fix: `/bellhop fix <notes>`.",
  "pr-not-open": "That PR is no longer open, so there is nothing to fix.",
};

type CommandTrigger = Extract<Trigger, { type: "command" }>;

/** Turns accepted commands into jobs, stops and replies. */
export class Commands {
  readonly #config: Config;
  readonly #github: GitHub;
  readonly #queue: Queue;

  constructor(options: { config: Config; github: GitHub; queue: Queue }) {
    this.#config = options.config;
    this.#github = options.github;
    this.#queue = options.queue;
  }

  async handle(trigger: Trigger): Promise<void> {
    if (trigger.type === "reply") return this.#reply(trigger, REPLIES[trigger.reason]);
    switch (trigger.verb) {
      case "build":
      case "run":
      case "plan":
        return this.#start(trigger, trigger.verb);
      case "fix":
        return this.#fix(trigger, trigger.pr!);
      case "retry":
        return this.#retry(trigger);
      case "stop":
        return this.#stop(trigger);
      case "status":
        return this.#status(trigger);
      case "go":
        // Plan jobs arrive in build step 5. Until then no issue can have children to build.
        return this.#reply(trigger, "There is no plan here with issues waiting to be built.");
    }
  }

  #reply(trigger: Trigger, text: string): void {
    this.#queue.handle(trigger.id, () => this.#queue.reply(trigger.repo, trigger.issue, text));
  }

  async #start(trigger: CommandTrigger, kind: Kind): Promise<void> {
    const { title } = await this.#github.getIssue(trigger.repo, trigger.issue);
    const pr = kind === "build" ? await this.#openPr(trigger.repo, trigger.issue) : undefined;
    this.#add(trigger, trigger.issue, pr, {
      ...base(trigger, trigger.issue),
      kind,
      notes: trigger.notes,
      title,
    });
  }

  async #fix(trigger: CommandTrigger, pr: PullRequest): Promise<void> {
    const issue = Number(/^bellhop\/issue-(\d+)-/.exec(pr.head.ref)?.[1]);
    if (!issue) return this.#reply(trigger, USAGE);
    const { title } = await this.#github.getIssue(trigger.repo, issue);
    this.#add(trigger, issue, undefined, {
      ...base(trigger, issue),
      kind: "fix",
      notes: trigger.notes,
      title,
      branch: pr.head.ref,
      pr_url: pr.html_url,
      pr_state: "open",
    });
  }

  async #retry(trigger: CommandTrigger): Promise<void> {
    const { repo, issue } = trigger;
    const last = this.#queue.latest(repo, issue);
    if (!last) return this.#reply(trigger, "There is no job on this issue to retry.");
    if (isActive(last)) return this.#reply(trigger, alreadyActive(last));
    if (last.state !== "blocked" && last.state !== "failed" && last.state !== "stopped") {
      return this.#reply(trigger, `Job ${last.id} finished (${last.state}), so there is nothing to retry.`);
    }
    if (this.#queue.isLost(last)) {
      return this.#reply(trigger, "That job was lost when the server was rebuilt. Post the original command again.");
    }

    let openPr: PullRequest | undefined;
    if (last.kind === "build") {
      openPr = await this.#openPr(repo, issue);
    } else if (last.kind === "fix") {
      const pr = await this.#github.getPullRequest(repo, Number(last.pr_url!.split("/").at(-1)));
      if (pr.state !== "open") return this.#reply(trigger, REPLIES["pr-not-open"]);
    }
    this.#add(trigger, issue, openPr, {
      ...base(trigger, issue),
      kind: last.kind,
      notes: [last.notes, trigger.notes].filter(Boolean).join("\n\n"),
      title: last.title,
      parent_issue: last.parent_issue,
      // Retrying a child whose dependency was dropped means: build it anyway.
      depends_on: last.code === "DEPENDENCY_DROPPED" ? "[]" : last.depends_on,
      branch: last.kind === "fix" ? last.branch : null,
      pr_url: last.kind === "fix" ? last.pr_url : null,
      pr_state: last.kind === "fix" ? "open" : null,
    });
  }

  #stop(trigger: CommandTrigger): void {
    this.#queue.handle(trigger.id, () => {
      const stopped = this.#queue.stop(trigger.repo, trigger.issue);
      if (stopped.length === 0) {
        this.#queue.reply(trigger.repo, trigger.issue, "Nothing is queued or running here, so there is nothing to stop.");
      }
    });
  }

  async #status(trigger: CommandTrigger): Promise<void> {
    const { repo, issue } = trigger;
    const job = this.#queue.latest(repo, issue);
    if (job) return this.#reply(trigger, statusBlock(job, this.#queue.check(job.id)));
    // After a rebuild the last status is only on the issue.
    const block = findStatusBlock((await this.#github.getIssue(repo, issue)).body ?? "");
    this.#reply(trigger, block ?? "Bellhop has no job on this issue.");
  }

  /** Queues a job unless something is in the way. */
  #add(trigger: Trigger, issue: number, openPr: PullRequest | undefined, job: NewJob): void {
    const queue = this.#queue;
    queue.handle(trigger.id, () => {
      const last = queue.latest(job.repo, issue);
      if (last && isActive(last)) return queue.reply(job.repo, trigger.issue, alreadyActive(last));
      if (openPr) {
        return queue.reply(job.repo, trigger.issue, `There is already an open PR for this issue: ${openPr.html_url}`);
      }
      if (job.kind === "fix") {
        const max = this.#config.max_fix_rounds_per_pr;
        const done = queue.fixRounds(job.pr_url!);
        if (done >= max) {
          return queue.addBlocked(job, "FIX_LIMIT", `This PR already had ${done} fix rounds, and the limit is ${max}.`);
        }
        job.fix_round = done + 1;
      }
      queue.add(job);
    });
  }

  async #openPr(repo: string, issue: number): Promise<PullRequest | undefined> {
    const open = await this.#github.listOpenPullRequests(repo);
    return open.find(
      (pr) =>
        pr.head.ref.startsWith(`bellhop/issue-${issue}-`) &&
        pr.head.repo?.full_name.toLowerCase() === repo.toLowerCase(),
    );
  }
}

function base(trigger: CommandTrigger, issue: number) {
  return {
    repo: trigger.repo,
    issue,
    trigger_id: trigger.id,
    command_text: `/bellhop ${trigger.verb} ${trigger.notes}`.trim(),
  };
}

const isActive = (job: Job) => job.state === "queued" || job.state === "running";
const alreadyActive = (job: Job) => `Job ${job.id} is already ${job.state} for this issue.`;
