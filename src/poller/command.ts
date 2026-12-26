export const VERBS = ["build", "run", "plan", "go", "fix", "retry", "stop", "status"] as const;
export type Verb = (typeof VERBS)[number];

export interface Command {
  /** undefined when the word after /bellhop is missing or not a known verb */
  verb: Verb | undefined;
  notes: string;
}

/** Hidden marker in everything Bellhop writes, so it never acts on its own comments. */
export const BELLHOP_MARKER = "<!-- bellhop -->";

/** Reads "/bellhop <verb> [notes]" from a comment. Returns undefined if it is not a command. */
export function parseCommand(body: string): Command | undefined {
  const [first = "", ...rest] = body.split(/\r?\n/);
  const match = /^\/bellhop(?:\s+(\S+)(.*))?\s*$/.exec(first);
  if (!match) return undefined;
  return {
    verb: VERBS.find((verb) => verb === match[1]),
    notes: [match[2] ?? "", ...rest].join("\n").trim(),
  };
}
