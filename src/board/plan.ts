import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { JobPlan, PlannedIssue } from "../queue/queue.js";

export const MAX_PLANNED = 8;
const MAX_TITLE = 200;

/** What a plan job must answer with. */
export const planSchema = z.object({
  outcome: z.enum(["done", "blocked"]),
  question: z.string(),
  summary: z.string(),
  issues: z.array(
    z.object({
      key: z.int(),
      title: z.string(),
      body: z.string(),
      size: z.enum(["small", "medium", "large"]),
      depends_on: z.array(z.int()),
    }),
  ),
});
type Proposed = z.infer<typeof planSchema>["issues"];

/** Bellhop writes these lines itself, once it knows the numbers. */
const LINKS = /^(?:Part of|Depends on) #\d+(?:, #\d+)*\.?[ \t]*$/gm;
const MARKER = /<!-- \/?bellhop.*?-->/gs;

/** Checks what Claude proposed and puts it in filing order. Returns undefined if it does not hold together. */
export function draftPlan(proposed: Proposed): JobPlan | undefined {
  const keys = new Set(proposed.map((issue) => issue.key));
  if (proposed.length === 0 || keys.size !== proposed.length) return undefined;
  if (proposed.some((issue) => !issue.title.trim() || !issue.body.trim() || issue.depends_on.some((key) => !keys.has(key)))) return undefined;

  const issues: PlannedIssue[] = [];
  const left = [...proposed];
  while (left.length > 0) {
    const next = left.findIndex((issue) => issue.depends_on.every((key) => issues.some((done) => done.key === key)));
    if (next === -1) return undefined; // they wait for each other
    const [issue] = left.splice(next, 1);
    issues.push({ ...issue!, title: cleanTitle(issue!.title), body: cleanBody(issue!.body), depends_on: [...new Set(issue!.depends_on)], id: randomUUID() });
  }
  return { state: "draft", issues };
}

export const cleanTitle = (title: string): string => title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
export const cleanBody = (body: string): string => body.replace(MARKER, "").replace(LINKS, "").trim();

/** Leaves some out. Whatever waited for one of those now waits for what that one waited for. */
export function keep(issues: PlannedIssue[], keys: Set<number>): PlannedIssue[] {
  const byKey = new Map(issues.map((issue) => [issue.key, issue]));
  const real = (key: number): number[] => (keys.has(key) ? [key] : byKey.get(key)!.depends_on.flatMap(real));
  return issues.filter((issue) => keys.has(issue.key)).map((issue) => ({ ...issue, depends_on: [...new Set(issue.depends_on.flatMap(real))] }));
}

export const childMarker = (parent: number, { key, id }: PlannedIssue): string => `<!-- bellhop:child parent=${parent} key=${key} id=${id} -->`;

/** The text of a part of a bigger ticket. Returns undefined while one it depends on has no number yet. */
export function childBody(plan: JobPlan, parent: number, issue: PlannedIssue): string | undefined {
  const numbers = issue.depends_on.map((key) => plan.issues.find((other) => other.key === key)?.issue);
  if (numbers.includes(undefined)) return undefined;
  const links = [`Part of #${parent}`, ...(numbers.length ? [`Depends on ${numbers.map((n) => `#${n}`).join(", ")}`] : [])];
  return `${issue.body}\n\n${links.join("\n")}`;
}

/** What an issue's text says about others. The owner may write a "Depends on" line by hand too. */
export function readLinks(body: string): { parent: number | null; dependsOn: number[] } {
  const parent = /<!-- bellhop:child parent=(\d+) /.exec(body)?.[1];
  const lines = body.match(/^Depends on #\d+(?:, #\d+)*(?=\.?[ \t]*\r?$)/gm) ?? [];
  const dependsOn = lines.flatMap((line) => [...line.matchAll(/#(\d+)/g)].map((found) => Number(found[1])));
  return { parent: parent ? Number(parent) : null, dependsOn: [...new Set(dependsOn)] };
}
