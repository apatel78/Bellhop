import type { Message } from "../queue/queue.js";

export const MAX_ANSWER = 4000;
const MAX_DIFF = 100_000;

const ASK_RULES = `Answer my last message. You may use the network. Nothing you write to disk is kept.
Put your whole answer in summary, in at most ${MAX_ANSWER} characters. Markdown is fine. Leave commit_title and follow_ups empty.
If the question is ambiguous or you cannot answer it, set outcome to blocked and put one specific question in question. If that question is a choice, put up to 2 short answers in options. Otherwise leave options empty.`;

const WITH_REPO = "This folder is a copy of my repo. Read what you need. This is a question, not a coding task: change no files.";
const NO_REPO = "There is no repo here, just an empty folder. This is not a coding task.";

const BUILD_RULES = `Do only what is asked, with the smallest reasonable change. Add or update tests when you change behavior. Do not touch .github/ or secrets. Commit locally. Do not push or open PRs. If the request is ambiguous or you cannot finish, set outcome to blocked and put one specific question in question.
If that question is a choice, put up to 2 short answers in options. Otherwise leave options empty.
Only what you commit is kept.
Put what you changed and why in summary, in a few plain sentences. It goes in the pull request, which other people may read, so do not repeat my messages in it.
Put a short title for the commit in commit_title, such as "Fix the login redirect".
If you notice real problems outside this ticket, do not fix them. Describe up to 3 in follow_ups. Otherwise leave it empty.`;

const conversation = (messages: Message[]) =>
  messages.map((m) => `${m.sender === "me" ? "Me" : "You"}:\n${m.text}`).join("\n\n---\n\n");

/** Builds the prompt for a question: the conversation so far, then the rules. */
export function askPrompt(messages: Message[], repo: string | null): string {
  return [`# Conversation\n\n${conversation(messages)}`, `# Rules\n\n${repo ? WITH_REPO : NO_REPO}\n${ASK_RULES}`].join("\n\n");
}

export interface BuildPrompt {
  /** Left out when someone else wrote it and the owner has not allowed it */
  ticket: { title: string; body: string } | undefined;
  messages: Message[];
  /** For a fix: what the pull request changes so far, and what its checks said */
  fix?: { diff: string; failure: string | undefined };
}

export function buildPrompt({ ticket, messages, fix }: BuildPrompt): string {
  const parts: string[] = [];
  if (ticket) parts.push(`# Ticket\n\n${ticket.title}\n\n${ticket.body}`.trim());
  if (messages.length > 0) parts.push(`# Our conversation about it, oldest first\n\n${conversation(messages)}`);
  if (fix) {
    const { diff, failure } = fix;
    const cut = diff.length > MAX_DIFF;
    parts.push(
      `# The pull request so far\n\nThis folder has the pull request's branch checked out. Do what my last message asks, on top of it. ` +
        `This is its diff${cut ? ", cut short because it is long. Read the files for the rest" : ""}:\n\n${cut ? diff.slice(0, MAX_DIFF) : diff}`,
    );
    if (failure) parts.push(`# What its checks said last time\n\n${failure}`);
  }
  return [...parts, `# Rules\n\nThis folder is a copy of my repo.\n${BUILD_RULES}`].join("\n\n");
}
