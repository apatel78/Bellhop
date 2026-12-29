import { z } from "zod";
import type { JobResult } from "../queue/queue.js";
import { parseReset } from "./reset-time.js";

/** What Claude must answer with. */
export const answerSchema = z.object({
  outcome: z.enum(["done", "blocked"]),
  summary: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  commit_title: z.string(),
  follow_ups: z.array(z.object({ title: z.string(), body: z.string() })),
});
export type Answer = z.infer<typeof answerSchema>;

/** The prompt goes in on stdin. Never add --bare: it ignores the subscription token. */
export function claudeCommand(maxTurns: number, schema: z.ZodType): string[] {
  // Without $schema, which Claude Code does not need.
  const { $schema: _, ...json } = z.toJSONSchema(schema);
  return [
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    String(maxTurns),
    "--permission-mode",
    "bypassPermissions",
    "--strict-mcp-config",
    "--json-schema",
    JSON.stringify(json),
  ];
}

interface Message {
  type?: string;
  subtype?: string;
  error?: string;
  is_error?: boolean;
  result?: string;
  num_turns?: number;
  structured_output?: unknown;
  rate_limit_info?: { status?: string; resetsAt?: number };
  message?: { content?: unknown };
}

type Failure = Pick<JobResult, "state" | "code" | "summary" | "turns"> & { resumeAt?: string };
export type Outcome<T> = { answer: T; turns: number | null } | { failure: Failure };

/** Follows Claude's stream-json output, one line at a time. */
export class ClaudeStream {
  #result: Message | undefined;
  #lastError: string | undefined;
  #resetsAt: number | undefined;
  readonly #onAction: (action: string) => void;

  /** onAction gets short descriptions such as "edit src/nav.tsx". Never file contents. */
  constructor(onAction: (action: string) => void) {
    this.#onAction = onAction;
  }

  line(text: string): void {
    let message: Message;
    try {
      message = JSON.parse(text) as Message;
    } catch {
      return; // not one of Claude's messages
    }
    if (!message || typeof message !== "object") return;

    if (message.type === "result") {
      this.#result = message; // there can be several: the last one counts
    } else if (message.type === "assistant") {
      this.#lastError = message.error;
      for (const block of Array.isArray(message.message?.content) ? message.message.content : []) {
        if (block?.type === "tool_use") this.#onAction(describeTool(block.name, block.input ?? {}));
      }
    } else if (message.type === "rate_limit_event" && message.rate_limit_info?.status === "rejected") {
      this.#resetsAt = message.rate_limit_info.resetsAt;
    }
  }

  /** Call once the process has ended. */
  finish<T>(schema: z.ZodType<T>, exitCode: number, now: number): Outcome<T> {
    const result = this.#result;
    const turns = result?.num_turns ?? null;
    const fail = (code: string, summary: string, extra: Partial<Failure> = {}): Outcome<T> => ({
      failure: { state: "failed", code, summary, turns, ...extra },
    });

    if (!result) return fail("CLAUDE_ERROR", `Claude Code ended without a result (exit code ${exitCode}).`);
    if (result.subtype === "error_max_turns") {
      return fail("MAX_TURNS", `Claude used all ${turns ?? "its"} turns without finishing. Nothing was pushed.`);
    }
    if (result.subtype === "error_max_structured_output_retries") return fail("BAD_OUTPUT", BAD_OUTPUT);
    if (result.is_error || result.subtype !== "success") return this.#explainError(result.result ?? "", now, fail);

    const answer = schema.safeParse(result.structured_output);
    return answer.success ? { answer: answer.data, turns } : fail("BAD_OUTPUT", BAD_OUTPUT);
  }

  #explainError<T>(
    text: string,
    now: number,
    fail: (code: string, summary: string, extra?: Partial<Failure>) => Outcome<T>,
  ): Outcome<T> {
    // Only this wording means the plan's limit. Other 429s are passing throttles.
    if (/hit your .*\b(session|weekly|opus|sonnet|fable)\b.* limit/i.test(text)) {
      const reset = this.#resetsAt ? this.#resetsAt * 1000 : parseReset(text, now);
      const known = reset !== undefined && reset > now;
      return fail("USAGE_LIMIT", "Your Claude plan's usage limit was reached.", {
        state: "blocked",
        resumeAt: new Date((known ? reset : now + 5 * 60 * 60 * 1000) + 60_000).toISOString(),
      });
    }
    if (this.#lastError === "authentication_failed" || /\b401\b|failed to authenticate|oauth token|\/login/i.test(text)) {
      return fail("AUTH_FAILED", "Claude refused the token, so nothing will run until it is renewed.", { state: "blocked" });
    }
    const detail = text.replace(/\s+/g, " ").trim().slice(0, 200);
    return fail("CLAUDE_ERROR", detail ? `Claude Code failed: ${detail}` : "Claude Code failed without saying why.");
  }
}

const BAD_OUTPUT = "Claude finished, but its answer was not in the form Bellhop needs.";

function describeTool(name: string, input: Record<string, unknown>): string {
  const path = String(input.file_path ?? input.notebook_path ?? "").replace(/^\/work\//, "");
  switch (name) {
    case "Read":
      return `read ${path}`;
    case "Edit":
    case "NotebookEdit":
      return `edit ${path}`;
    case "Write":
      return `write ${path}`;
    case "Bash": {
      // The program only: the rest can hold file contents.
      const program = /^\s*([\w./-]+)(?=\s|$)/.exec(String(input.command ?? ""))?.[1];
      return program ? `run ${program}` : "run a command";
    }
    case "WebSearch":
      return "search the web";
    case "WebFetch":
      return `fetch ${URL.parse(String(input.url))?.hostname ?? "a page"}`;
    case "StructuredOutput":
      return "answer";
    default:
      return `use ${name}`;
  }
}
