export type Log = (message: string) => void;

/** Logs one line per message, with every known secret replaced by [hidden]. */
export function createLog(secrets: string[], write: Log = console.log): Log {
  const hide = secrets.filter((s) => s.length > 0);
  return (message) => {
    let line = message;
    for (const secret of hide) line = line.replaceAll(secret, "[hidden]");
    write(`${new Date().toISOString()} ${line}`);
  };
}
