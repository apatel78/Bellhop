export type Log = (message: string) => void;
export type Redact = (text: string) => string;

/** What Claude and GitHub tokens look like. Orca has tokens of its own, which Bellhop never gets to know. */
const TOKEN = /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|gh[oprsu]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{30,})/g;

/** Replaces every known secret, and all that looks like a token, with [hidden]. Used for logs, stored messages and all text sent to GitHub. */
export function createRedactor(secrets: string[]): Redact {
  const hide = secrets.filter((s) => s.length > 0);
  return (text) => hide.reduce((out, secret) => out.replaceAll(secret, "[hidden]"), text).replace(TOKEN, "[hidden]");
}

/** Logs one line per message. */
export function createLog(redact: Redact, write: Log = console.log): Log {
  return (message) => write(`${new Date().toISOString()} ${redact(message)}`);
}
