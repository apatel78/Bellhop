import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { loadConfig, parseConfig } from "../src/config/config.js";
import { readSecrets } from "../src/config/env.js";
import { createLog, createRedactor } from "../src/log.js";
import { CONFIG_YAML } from "./helpers.js";

const example = readFileSync("config.example.yaml", "utf8");

test("the example config is refused, naming every line to fill in", () => {
  expect(() => parseConfig(example)).toThrow(/values to fill in[\s\S]*OWNER\/REPO[\s\S]*DISPLAY_NAME/);
});

test("the example config works once filled in", () => {
  const filled = example.replace(/<<FILL:(\w+)[^>]*>>/g, (_, name) =>
    name === "OWNER" ? "me/app" : name === "APP_HOST" ? "b.ts.net" : "x",
  );
  expect(parseConfig(filled)).toMatchObject({ poll_seconds: 60, max_jobs_per_day: 8, repos: [{ full_name: "me/app" }] });
});

test("a placeholder left in a comment still counts", () => {
  expect(() => parseConfig(`${CONFIG_YAML}\n# <<FILL:X>>`)).toThrow(/fill in/);
});

test("defaults are applied, and empty setup and check are allowed", () => {
  const config = parseConfig(CONFIG_YAML.replace("npm ci", '""').replace("npm test", '""'));
  expect(config).toMatchObject({ max_turns: 40, paused: false, ui: { port: 8787 }, models: { medium: "sonnet", large: "opus", review: "opus" }, auto_review: true });
  expect(config.repos[0]).toMatchObject({ setup: "", check: "", image: "bellhop-job" });
});

test.each([
  ["a misspelled key", `${CONFIG_YAML}\nmax_job_per_day: 3`, /max_job_per_day/],
  ["a repo without an owner", CONFIG_YAML.replace("owner/app", "app"), /repos\.0\.full_name.*owner\/name/],
  ["a repo listed twice", CONFIG_YAML.replace("ui:", "  - { full_name: Owner/App, base: main, setup: '', check: '' }\nui:"), /listed twice/],
  ["a web address as the host", CONFIG_YAML.replace("bellhop.example", "https://bellhop.example"), /ui\.host/],
  ["a model that is really a flag", `${CONFIG_YAML}\nmodels: { ask: --bare }`, /models\.ask/],
  ["broken YAML", "a: [", /not valid YAML/],
  ["an empty file", "", /config/],
])("refuses %s", (_, yaml, message) => {
  expect(() => parseConfig(yaml)).toThrow(message);
});

test("a missing config file gives a clear error", () => {
  expect(() => loadConfig("/nope/config.yaml")).toThrow(/cannot read config/);
});

test.each([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
])("refuses to start with %s set, without printing its value", (name) => {
  expect(() => readSecrets({ GITHUB_TOKEN: "t", [name]: "secret-value" })).toThrow(new RegExp(`^unset ${name}: (?!.*secret-value)`));
});

test("needs both tokens", () => {
  expect(() => readSecrets({})).toThrow(/GITHUB_TOKEN/);
  expect(() => readSecrets({ GITHUB_TOKEN: "t" })).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
  expect(readSecrets({ GITHUB_TOKEN: " t ", CLAUDE_CODE_OAUTH_TOKEN: "c" })).toEqual({ githubToken: "t", claudeToken: "c" });
});

test("the keys for notifications are optional", () => {
  const env = { GITHUB_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "c", PUSH_PUBLIC_KEY: "a" };
  expect(readSecrets(env).pushKeys).toBeUndefined();
  expect(readSecrets({ ...env, PUSH_PRIVATE_KEY: "b" }).pushKeys).toEqual({ publicKey: "a", privateKey: "b" });
});

test("text that looks like a token is hidden too, and ordinary words are not", () => {
  const redact = createRedactor([]);
  for (const token of [`ghp_${"a1".repeat(18)}`, `gho_${"a1".repeat(18)}`, `github_pat_${"A_1".repeat(20)}`, `sk-ant-oat01-${"a-1".repeat(20)}`]) {
    expect(redact(`x ${token}, y`)).toBe("x [hidden], y");
  }
  const plain = "Paste the token. It starts with sk-ant-oat or github_pat_.";
  expect(redact(plain)).toBe(plain);
});

test("the log hides secrets", () => {
  const lines: string[] = [];
  createLog(createRedactor(["tok123", ""]), (line) => lines.push(line))("a tok123 b tok123");
  expect(lines[0]).toMatch(/ a \[hidden\] b \[hidden\]$/);
});
