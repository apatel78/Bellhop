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

const REVIEW_RULES = `Check whether the work does what was asked, and look for bugs, missing cases and missing tests. Read the code around it, and run what you need.
Fix only what is clearly wrong, with the smallest reasonable change, and commit it locally. Only what you commit is kept. Do not restyle, rename or add things nobody asked for. Do not touch .github/ or secrets. Do not push or open PRs.
Put each thing you fixed and committed in fixed, in one plain sentence. Put real problems you did not fix in open, in one plain sentence each. Leave both empty if the work is fine. Do not list matters of taste.
Put your verdict in summary, in one or two plain sentences. What you write goes in the pull request, which other people may read, so do not repeat my messages in it.
If you committed anything, put a short title for it in commit_title. Otherwise leave it empty.
Set outcome to done, or to blocked if you could not review the work.`;

/** Starts the first message of a planning chat, so Bellhop can tell it from what the owner typed. */
const PLANNING_START = "Help me plan the ticket below. We are only talking for now: nothing gets built in this chat.";
const MAX_TICKET = 30_000; // it goes in as one argument of a command, which Linux limits to 128 KB
const MAX_TALK = 200_000;

const PLANNING_RULES = `This folder is a copy of my repo. Read the code you need first. Change no files, commit nothing, push nothing.
Then ask me about whatever is unclear, one question at a time. With each question, say which answer you would pick and why, in a sentence or two. Ask in plain text, not with a question tool: I may be reading this on my phone.
Do not ask what the code can tell you. When nothing important is unclear, stop asking and end with a short written plan: what will change, what is left out, and the parts it falls into if it is too big for one pull request.`;

const TICKET_RULES = `Turn what we agreed into tickets. Read the code in this folder if you need to, but change no files.
Use as few tickets as make sense, and never more than 8. If it fits in one pull request, make one ticket. Each ticket must leave the project working when it is merged on its own.
Each ticket goes to someone who has not seen our conversation, so put everything they need in body: what to do and why, the decisions we made, and then a "## Acceptance criteria" heading with bullets that can be checked. Markdown is fine. Do not write "Part of" or "Depends on" lines: those are added for you.
Number the tickets from 1 in key. Put the keys of tickets that must be merged first in depends_on, and leave it empty where the order does not matter. Set size to small (one change you can say in a sentence), medium (a few files) or large (several parts of the project).
Put the whole plan in summary, in a few plain sentences. The tickets go on GitHub, which other people may read, so do not repeat my messages in them.
Set outcome to done and leave question empty. If something important was never settled, set outcome to blocked, put one specific question in question and leave issues empty.`;

const conversation = (messages: Message[]) =>
  messages.map((m) => `${m.sender === "me" ? "Me" : "You"}:\n${m.text}`).join("\n\n---\n\n");

/** Builds the prompt for a question: the conversation so far, then the rules. */
export function askPrompt(messages: Message[], repo: string | null): string {
  return [`# Conversation\n\n${conversation(messages)}`, `# Rules\n\n${repo ? WITH_REPO : NO_REPO}\n${ASK_RULES}`].join("\n\n");
}

export const isPlanningPrompt = (text: string): boolean => text.trimStart().startsWith(PLANNING_START);

/** Opens a planning chat. "opening" is what the owner said along with it. */
export function planningPrompt(ticket: { title: string; body: string }, opening: string): string {
  const body = ticket.body.length > MAX_TICKET ? `${ticket.body.slice(0, MAX_TICKET)}\n\n(Cut short: the ticket is very long.)` : ticket.body;
  const parts = [PLANNING_START, PLANNING_RULES, `# The ticket\n\n${ticket.title}\n\n${body}`.trim()];
  if (opening) parts.push(`# What I want to add\n\n${opening}`);
  return parts.join("\n\n");
}

/** Turns a planning chat into tickets. */
export function ticketsPrompt({ ticket, talk, messages }: { ticket: BuildPrompt["ticket"]; talk: { from: string; text: string }[]; messages: Message[] }): string {
  const all = talk.filter((one) => one.from !== "error").map((one) => `${one.from === "me" ? "Me" : "You"}:\n${one.text}`).join("\n\n---\n\n");
  const shown = all.length > MAX_TALK ? `(The beginning is left out because it is long.)\n\n${all.slice(-MAX_TALK)}` : all;
  return [
    ...request(ticket, []),
    `# How we planned it, oldest first\n\n${shown}`,
    ...(messages.length > 0 ? [`# What we said about the tickets since\n\n${conversation(messages)}`] : []),
    `# Rules\n\nThis folder is a copy of my repo. You are planning, not building.\n${TICKET_RULES}`,
  ].join("\n\n");
}

export interface BuildPrompt {
  /** Left out when someone else wrote it and the owner has not allowed it */
  ticket: { title: string; body: string } | undefined;
  messages: Message[];
  /** The bigger plan this is a part of */
  plan?: string | undefined;
  /** For a fix: what the pull request changes so far, and what its checks said */
  fix?: { diff: string; failure: string | undefined };
}

function request(ticket: BuildPrompt["ticket"], messages: Message[]): string[] {
  const parts: string[] = [];
  if (ticket) parts.push(`# Ticket\n\n${ticket.title}\n\n${ticket.body}`.trim());
  if (messages.length > 0) parts.push(`# Our conversation about it, oldest first\n\n${conversation(messages)}`);
  return parts;
}

/** A long diff is cut short, and says so. */
function shown(diff: string): string {
  const cut = diff.length > MAX_DIFF;
  return `${cut ? ", cut short because it is long. Read the files for the rest" : ""}:\n\n${cut ? diff.slice(0, MAX_DIFF) : diff}`;
}

export function buildPrompt({ ticket, messages, plan, fix }: BuildPrompt): string {
  const parts = request(ticket, messages);
  if (plan) parts.unshift(`# The bigger plan\n\nThis ticket is one part of it. Do only this part.\n\n${plan}`);
  if (fix) {
    const { diff, failure } = fix;
    parts.push(
      `# The pull request so far\n\nThis folder has the pull request's branch checked out. Do what my last message asks, on top of it. ` +
        `This is its diff${shown(diff)}`,
    );
    if (failure) parts.push(`# What its checks said last time\n\n${failure}`);
  }
  return [...parts, `# Rules\n\nThis folder is a copy of my repo.\n${BUILD_RULES}`].join("\n\n");
}

/** For a second look at finished work, in a session that knows nothing of how it was made. */
export function reviewPrompt({ ticket, messages, diff }: Pick<BuildPrompt, "ticket" | "messages"> & { diff: string }): string {
  return [
    ...request(ticket, messages),
    `# The work to review\n\nSomeone else did this work. This folder has it checked out and committed. This is its diff${shown(diff)}`,
    `# Rules\n\nThis folder is a copy of my repo. You are reviewing, not building.\n${REVIEW_RULES}`,
  ].join("\n\n");
}
