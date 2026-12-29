import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { basicAuth, GitRepos } from "../src/runner/repos.js";

let dir: string;
let origin: string;
const never = new AbortController().signal;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: "pipe" });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bellhop-"));
  origin = join(dir, "origin");
  mkdirSync(origin);
  git("init", "-q", "-b", "main", "--object-format=sha256"); // like the owner's own repo
  commit("one");
});
afterEach(() => rmSync(dir, { recursive: true }));

function commit(text: string) {
  writeFileSync(join(origin, "file.txt"), text);
  git("add", ".");
  git("commit", "-q", "-m", text);
}

const repos = () => new GitRepos(dir, "TOKEN", ["CLAUDE-SECRET"], { url: () => origin, waitMs: 1 });
const read = (folder: string) => readFileSync(join(dir, folder, "file.txt"), "utf8");

test("each copy has the newest commit, and knows nothing about GitHub or the token", async () => {
  await repos().clone("owner/app", "main", join(dir, "a"), never);
  expect(read("a")).toBe("one");
  commit("two");
  await repos().clone("owner/app", "main", join(dir, "b"), never);
  expect(read("b")).toBe("two");
  expect(readdirSync(join(dir, "mirrors"))).toEqual(["owner__app.git"]);

  for (const config of ["b/.git/config", "mirrors/owner__app.git/config"]) {
    const text = readFileSync(join(dir, config), "utf8");
    expect(text).not.toContain("TOKEN");
    expect(text).not.toContain(basicAuth("TOKEN"));
  }
  expect(readFileSync(join(dir, "b/.git/config"), "utf8")).not.toContain("remote");
});

test("a branch or repo that is not there is an error, and a later try starts clean", async () => {
  await expect(repos().clone("owner/app", "nope", join(dir, "a"), never)).rejects.toThrow();
  const missing = new GitRepos(dir, "TOKEN", ["CLAUDE-SECRET"], { url: () => join(dir, "nothing"), waitMs: 1 });
  await expect(missing.clone("owner/other", "main", join(dir, "b"), never)).rejects.toThrow();
  expect(existsSync(join(dir, "mirrors", "owner__other.git"))).toBe(false);
});

test("stops when told to", async () => {
  await expect(repos().clone("owner/app", "main", join(dir, "a"), AbortSignal.abort())).rejects.toThrow();
});
