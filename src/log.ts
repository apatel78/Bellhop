export type Log = (message: string) => void;
export type Redact = (text: string) => string;

/** Replaces every known secret with [hidden]. Used for logs, stored messages and all text sent to GitHub. */
export function createRedactor(secrets: string[]): Redact {
  const hide = secrets.filter((s) => s.length > 0);
  return (text) => hide.reduce((out, secret) => out.replaceAll(secret, "[hidden]"), text);
}

/** Logs one line per message. */
export function createLog(redact: Redact, write: Log = console.log): Log {
  return (message) => write(`${new Date().toISOString()} ${redact(message)}`);
}
