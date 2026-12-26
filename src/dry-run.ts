import type { Log } from "./log.js";
import type { ReplyReason, Trigger } from "./poller/poller.js";

const REPLIES: Record<ReplyReason, string> = {
  usage: "the command list (unknown command, or it does not work here)",
  "fix-needs-notes": "that fix needs notes",
  "pr-not-open": "that the PR is no longer open",
};

/** Says what Bellhop would do, and does nothing. */
export function dryRun(log: Log): (trigger: Trigger) => void {
  return (trigger) => {
    const where = `${trigger.repo}#${trigger.issue} (${trigger.id})`;
    if (trigger.type === "reply") {
      log(`[dry run] ${where}: would reply with ${REPLIES[trigger.reason]}`);
      return;
    }
    const branch = trigger.pr ? ` on ${trigger.pr.head.ref}` : "";
    const notes = trigger.notes ? `, notes ${JSON.stringify(trigger.notes)}` : "";
    log(`[dry run] ${where}: would accept ${trigger.verb}${branch}${notes}`);
  };
}
