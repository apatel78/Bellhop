import { useEffect, useState, type AnchorHTMLAttributes, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Action, ActionResult, JobView } from "../api/types.ts";
import { act } from "./api.ts";
import { jobTag, type Tone } from "./words.ts";

/** Moves to another page of the app without loading it again. */
export function go(path: string): void {
  history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
  scrollTo(0, 0);
}

export function Link({ to, ...rest }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      {...rest}
      href={to}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        go(to);
      }}
    />
  );
}

export const Out = ({ to, children, ...rest }: { to: string; children: ReactNode } & AnchorHTMLAttributes<HTMLAnchorElement>) => (
  <a {...rest} href={to} target="_blank" rel="noreferrer">
    {children}
  </a>
);

export function PageHead({ title, sub }: { title: string; sub: ReactNode }) {
  return (
    <header className="top">
      <div className="bar">
        <Link to="/" className="back" aria-label="Back to the board">
          ‹
        </Link>
        <div className="grow">
          <h1>{title}</h1>
          <div className="sub">{sub}</div>
        </div>
      </div>
    </header>
  );
}

export const Tag = ({ tone, children }: { tone: Tone; children: ReactNode }) => <span className={`tag ${tone}`}>{children}</span>;

export function JobTag({ job }: { job: JobView }) {
  const { text, tone } = jobTag(job);
  return <Tag tone={tone}>{text}</Tag>;
}

/** Markdown with no HTML and no images, so nothing in it can load anything from elsewhere. */
export const Text = ({ children }: { children: string }) => (
  <div className="text">
    <Markdown
      remarkPlugins={[remarkGfm]}
      skipHtml
      components={{
        img: ({ alt }) => <em>[image{alt ? `: ${alt}` : ""}]</em>,
        a: ({ href, children }) => (href ? <Out to={href}>{children}</Out> : <>{children}</>),
      }}
    >
      {children}
    </Markdown>
  </div>
);

/** Sends actions one at a time, and keeps what went wrong for showing. */
export function useAct() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** Resolves to undefined if it was refused. */
  const send = async (action: Action): Promise<ActionResult | undefined> => {
    setBusy(true);
    setError(undefined);
    try {
      return await act(action);
    } catch (problem) {
      setError((problem as Error).message);
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, send };
}

export const Problem = ({ children }: { children: ReactNode }) =>
  children ? (
    <p className="problem" role="alert">
      {children}
    </p>
  ) : null;

/** Draws again every second while something is running, for its clock. */
export function useTick(on: boolean): void {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [on]);
}

/** Text that survives leaving the page, until it is sent. */
export function useDraft(name: string): [string, (text: string) => void] {
  const key = `draft:${name}`;
  const [text, setText] = useState(() => sessionStorage.getItem(key) ?? "");
  return [
    text,
    (next) => {
      setText(next);
      if (next) sessionStorage.setItem(key, next);
      else sessionStorage.removeItem(key);
    },
  ];
}

export function Loading({ error, back }: { error: "unreachable" | "missing" | undefined; back?: boolean }) {
  return (
    <main className="empty-page">
      {error === "missing" ? "Bellhop does not have that." : error ? "Can't reach Bellhop. Is Tailscale on?" : "One moment…"}
      {back && <Link to="/">Back to the board</Link>}
    </main>
  );
}

export const Unreachable = ({ error }: { error: string | undefined }) =>
  error ? <p className="banner bad">Can't reach Bellhop. Is Tailscale on? This is how things were a moment ago.</p> : null;
