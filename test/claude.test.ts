import { expect, test } from "vitest";
import { answerSchema, claudeCommand, ClaudeStream } from "../src/runner/claude.js";
import { parseReset } from "../src/runner/reset-time.js";

const NOW = Date.parse("2026-12-28T14:00:00Z"); // a Monday
const answer = { outcome: "done", summary: "Hi", question: "", options: [], commit_title: "", follow_ups: [] };
const success = { type: "result", subtype: "success", is_error: false, num_turns: 3, structured_output: answer };

function finish(messages: unknown[], actions: string[] = []) {
  const stream = new ClaudeStream((a) => actions.push(a));
  for (const m of messages) stream.line(typeof m === "string" ? m : JSON.stringify(m));
  return stream.finish(answerSchema, 1, NOW);
}
const failure = (messages: unknown[]) => {
  const outcome = finish(messages);
  return "failure" in outcome ? outcome.failure : undefined;
};
const apiError = (result: string) => ({ type: "result", subtype: "success", is_error: true, num_turns: 1, result });

test("the command is the spec's, and never --bare", () => {
  const command = claudeCommand("sonnet", 40, answerSchema);
  expect(command.slice(0, -1).join(" ")).toBe(
    "claude -p --model sonnet --output-format stream-json --verbose --max-turns 40 --permission-mode bypassPermissions --strict-mcp-config --json-schema",
  );
  const schema = JSON.parse(command.at(-1)!);
  expect(schema.required).toEqual(["outcome", "summary", "question", "options", "commit_title", "follow_ups"]);
});

test("takes the last result, and survives lines that are not messages", () => {
  const early = { ...success, structured_output: { ...answer, summary: "Too early" } };
  expect(finish(["warning: x", "null", "", early, success])).toEqual({ answer, used: { turns: 3 } });
});

test("describes tool use without file contents", () => {
  const tool = (name: string, input: object) => ({ type: "tool_use", name, input });
  const actions: string[] = [];
  finish(
    [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "private thoughts" },
            tool("Read", { file_path: "/work/src/nav.tsx" }),
            tool("Edit", { file_path: "/work/a.ts", new_string: "CONTENT" }),
            tool("Write", { file_path: "b.ts", content: "CONTENT" }),
            tool("Bash", { command: "npm test -- CONTENT" }),
            tool("Bash", { command: "TOKEN=CONTENT curl x" }),
            tool("WebFetch", { url: "https://example.com/CONTENT" }),
            tool("WebFetch", {}),
            tool("Agent", { prompt: "CONTENT" }),
          ],
        },
      },
      { type: "assistant", message: { content: "plain" } },
    ],
    actions,
  );
  expect(actions).toEqual([
    "read src/nav.tsx",
    "edit a.ts",
    "write b.ts",
    "run npm",
    "run a command",
    "fetch example.com",
    "fetch a page",
    "use Agent",
  ]);
});

test.each([
  ["no result at all", [], "failed", "CLAUDE_ERROR"],
  ["too many turns", [{ type: "result", subtype: "error_max_turns", num_turns: 40 }], "failed", "MAX_TURNS"],
  ["no valid answer after retries", [{ type: "result", subtype: "error_max_structured_output_retries" }], "failed", "BAD_OUTPUT"],
  ["success without an answer", [{ ...success, structured_output: undefined }], "failed", "BAD_OUTPUT"],
  ["an answer in the wrong form", [{ ...success, structured_output: { outcome: "maybe" } }], "failed", "BAD_OUTPUT"],
  ["an error dressed as success", [{ ...apiError("API Error: 500 broke"), structured_output: answer }], "failed", "CLAUDE_ERROR"],
  ["a crash while running", [{ type: "result", subtype: "error_during_execution", is_error: false }], "failed", "CLAUDE_ERROR"],
  ["a passing throttle", [apiError("Request rejected (429)")], "failed", "CLAUDE_ERROR"],
  ["a server throttle", [apiError("Server is temporarily limiting requests (not your usage limit)")], "failed", "CLAUDE_ERROR"],
  ["a spend limit", [apiError("You've hit your monthly spend limit · raise it")], "failed", "CLAUDE_ERROR"],
  ["an expired token", [apiError("API Error: 401 OAuth token has expired")], "blocked", "AUTH_FAILED"],
  [
    "an auth error by its type",
    [{ type: "assistant", error: "authentication_failed", message: { content: [] } }, apiError("Nope")],
    "blocked",
    "AUTH_FAILED",
  ],
])("%s", (_, messages, state, code) => {
  expect(failure(messages)).toMatchObject({ state, code });
});

test.each([
  ["You've hit your session limit · resets 3:45pm", "2026-12-28T15:46:00.000Z"],
  ["You’ve hit your weekly limit · resets Mon 12:00am", "2027-01-04T00:01:00.000Z"],
  ["You've hit your Opus limit", "2026-12-28T19:01:00.000Z"],
  ["You've hit your monthly spend limit · your session limit resets 3:45pm", "2026-12-28T15:46:00.000Z"],
])("usage limit: %s", (text, resumeAt) => {
  expect(failure([apiError(text)])).toMatchObject({ state: "blocked", code: "USAGE_LIMIT", resumeAt });
});

test("Claude's own reset time beats the one in the message", () => {
  const event = { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: (NOW + 3_600_000) / 1000 } };
  expect(failure([event, apiError("You've hit your session limit · resets 9pm")])?.resumeAt).toBe("2026-12-28T15:01:00.000Z");
});

test.each([
  ["resets 3:45pm", "2026-12-28T15:45:00.000Z"],
  ["resets 9am", "2026-12-29T09:00:00.000Z"],
  ["resets 12pm", "2026-12-29T12:00:00.000Z"],
  ["resets Wed 1:05am", "2026-12-30T01:05:00.000Z"],
  ["resets Mon 3pm", "2026-12-28T15:00:00.000Z"],
  ["resets Jan 2, 9am", "2027-01-02T09:00:00.000Z"],
  ["resets Dec 30 at 9am", "2026-12-30T09:00:00.000Z"],
  ["resets soon", undefined],
])("reads %j", (text, expected) => {
  const at = parseReset(text, NOW);
  expect(at && new Date(at).toISOString()).toBe(expected);
});

test("counts tokens, and passes on how full the plan is", () => {
  const limits: unknown[] = [];
  const stream = new ClaudeStream(() => {}, (limit) => limits.push(limit));
  const info = { status: "allowed_warning", resetsAt: 1798488000, rateLimitType: "five_hour", utilization: 0.8 };
  stream.line(JSON.stringify({ type: "rate_limit_event", rate_limit_info: info }));
  stream.line(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }));
  const usage = { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 90, output_tokens: 40 };
  stream.line(JSON.stringify({ ...success, usage }));
  expect(stream.finish(answerSchema, 0, NOW)).toMatchObject({ used: { turns: 3, input_tokens: 600, output_tokens: 40 } });
  expect(limits).toEqual([
    { status: "allowed_warning", window: "five_hour", used: 0.8, resetsAt: "2026-12-28T20:00:00.000Z" },
    { status: "allowed", window: null, used: null, resetsAt: null },
  ]);
});
