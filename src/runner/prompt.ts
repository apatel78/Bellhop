import type { Message } from "../queue/queue.js";

export const MAX_ANSWER = 4000;

const RULES = `Answer my last message. You may use the network. Nothing you write to disk is kept.
Put your whole answer in summary, in at most ${MAX_ANSWER} characters. Markdown is fine. Leave commit_title and follow_ups empty.
If the question is ambiguous or you cannot answer it, set outcome to blocked and put one specific question in question. If that question is a choice, put up to 2 short answers in options. Otherwise leave options empty.`;

const WITH_REPO = "This folder is a copy of my repo. Read what you need. This is a question, not a coding task: change no files.";
const NO_REPO = "There is no repo here, just an empty folder. This is not a coding task.";

/** Builds the prompt for a question: the conversation so far, then the rules. */
export function askPrompt(messages: Message[], repo: string | null): string {
  const said = messages.map((m) => `${m.sender === "me" ? "Me" : "You"}:\n${m.text}`).join("\n\n---\n\n");
  return [`# Conversation\n\n${said}`, `# Rules\n\n${repo ? WITH_REPO : NO_REPO}\n${RULES}`].join("\n\n");
}
