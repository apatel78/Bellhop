import type { Comment, Issue, User } from "../github/client.js";
import { BELLHOP_MARKER, parseCommand } from "../poller/command.js";

export const MAX_ANSWER = 4000;

const RUN_RULES = `Do only what is asked. This is not a coding task: there is no repo here, and no files are kept. You may use the network.
Put your whole answer in summary, in at most ${MAX_ANSWER} characters. Leave commit_title and follow_ups empty.
If the request is ambiguous or you cannot finish, set outcome to blocked and put one specific question in question. If that question is a choice, put up to 2 short answers in options. Otherwise leave options empty.`;

/**
 * Builds the prompt for a run job, or returns undefined if the owner wrote nothing to act on.
 * Words from anyone but the owner are never included.
 */
export function runPrompt(issue: Issue, comments: Comment[], notes: string, owner: string): string | undefined {
  const isOwner = (user: User | null) => user?.type === "User" && user.login.toLowerCase() === owner.toLowerCase();

  const parts: string[] = [];
  if (isOwner(issue.user)) {
    parts.push(section("Task", [issue.title, withoutBlocks(issue.body ?? "")].filter(Boolean).join("\n\n")));
  }
  const said = comments
    .filter((c) => isOwner(c.user) && !c.body?.includes(BELLHOP_MARKER) && !parseCommand(c.body ?? ""))
    .map((c) => withoutBlocks(c.body ?? ""))
    .filter(Boolean);
  if (said.length > 0) parts.push(section("Comments", said.join("\n\n---\n\n")));
  if (notes) parts.push(section("Notes", notes));

  return parts.length > 0 ? [...parts, section("Rules", RUN_RULES)].join("\n\n") : undefined;
}

const section = (title: string, text: string) => `# ${title}\n\n${text}`;

/** Drops the blocks and markers Bellhop keeps in issue bodies. */
export function withoutBlocks(body: string): string {
  return body
    .replace(/<!-- (bellhop-status|bellhop-plan) -->[\s\S]*?<!-- \/\1 -->/g, "")
    .replace(/<!-- \/?bellhop.*?-->/g, "")
    .trim();
}
