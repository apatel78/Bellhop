import type { Chat, Orca, Worktree, WorkState } from "../src/orca/orca.ts";

/** An Orca in memory. It remembers what was asked of it, so tests and the demo can look at it. */
export class FakeOrca implements Orca {
  up = true;
  /** Everything asked of it that changes something, in order */
  did: string[] = [];
  chats = new Map<string, Chat>();
  trees: Worktree[] = [];
  states = new Map<string, WorkState>();
  prompts: string[] = [];
  /** Throw from here to make a call fail. */
  before: (call: string) => void = () => {};

  /** What Claude says next in a chat */
  say(session: string, text: string) {
    const chat = this.chats.get(session)!;
    chat.said.push({ from: "bellhop", text });
    chat.working = false;
  }

  async isUp() {
    return this.up;
  }

  async takeRepo(repo: string) {
    this.#do(`copy ${repo}`);
  }

  async openChat({ name, base, model, prompt }: Parameters<Orca["openChat"]>[0]) {
    this.#do(`chat ${name} on ${base} with ${model}`);
    const session = `s${this.chats.size + 1}`;
    this.prompts.push(prompt);
    this.chats.set(session, { said: [{ from: "me", text: prompt }], limited: false, working: true });
    this.trees.push({ path: `/orca/app/${name}`, branch: `refs/heads/${name}` });
    return { session, path: `/orca/app/${name}` };
  }

  async readChat(session: string) {
    this.before(`read ${session}`);
    return structuredClone(this.chats.get(session));
  }

  async send(session: string, text: string) {
    this.#do(`send ${text}`);
    const chat = this.chats.get(session)!;
    chat.said.push({ from: "me", text });
    chat.working = true;
  }

  async openBranch({ name, branch }: Parameters<Orca["openBranch"]>[0]) {
    this.#do(`open ${branch}`);
    this.trees.push({ path: `/orca/app/${name}`, branch: `refs/heads/${branch}` });
    return `/orca/app/${name}`;
  }

  async workState(path: string) {
    return this.states.get(path) ?? "clean";
  }

  async remove(path: string) {
    this.#do(`remove ${path}`);
    this.trees = this.trees.filter((tree) => tree.path !== path);
  }

  async worktrees() {
    return [...this.trees];
  }

  async follow(job: number, title: string) {
    this.#do(`tab ${title}`);
    return `tab-${job}`;
  }

  async closeTab(tab: string) {
    this.#do(`close ${tab}`);
  }

  #do(what: string) {
    this.before(what);
    this.did.push(what);
  }
}
