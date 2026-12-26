import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

/** A problem the owner has to fix before Bellhop can start. */
export class StartupError extends Error {}

const repoName = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "must look like owner/name");
const text = z.string().trim().min(1);

const configSchema = z
  .strictObject({
    owner_login: text,
    inbox_repo: repoName,
    repos: z
      .array(
        z.strictObject({
          full_name: repoName,
          base: text,
          setup: z.string(),
          check: z.string(),
          image: text.default("bellhop-job"),
        }),
      )
      .min(1),
    poll_seconds: z.int().min(10).default(60),
    max_jobs_per_day: z.int().min(1).default(8),
    max_turns: z.int().min(1).default(40),
    job_timeout_minutes: z.int().min(1).default(30),
    max_fix_rounds_per_pr: z.int().min(0).default(3),
    paused: z.boolean().default(false),
    ui: z.strictObject({
      port: z.int().min(1).max(65535).default(8787),
      tailscale_login: text,
      display_name: text,
    }),
  })
  .superRefine((config, ctx) => {
    const seen = new Set([config.inbox_repo.toLowerCase()]);
    config.repos.forEach((repo, i) => {
      const name = repo.full_name.toLowerCase();
      if (seen.has(name)) {
        ctx.addIssue({
          code: "custom",
          path: ["repos", i, "full_name"],
          message: "is listed twice, or is also the inbox repo",
        });
      }
      seen.add(name);
    });
  });

export type Config = z.infer<typeof configSchema>;

export function parseConfig(source: string): Config {
  const unfilled = source
    .split("\n")
    .flatMap((line, i) => (line.includes("<<FILL") ? [`line ${i + 1}: ${line.trim()}`] : []));
  if (unfilled.length > 0) {
    throw new StartupError(`config still has values to fill in:\n  ${unfilled.join("\n  ")}`);
  }

  let raw: unknown;
  try {
    raw = parse(source);
  } catch (error) {
    throw new StartupError(`config is not valid YAML: ${(error as Error).message}`);
  }

  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`);
    throw new StartupError(`config has problems:\n  ${problems.join("\n  ")}`);
  }
  return result.data;
}

export function loadConfig(path: string): Config {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    throw new StartupError(`cannot read config: ${(error as Error).message}`);
  }
  return parseConfig(source);
}
