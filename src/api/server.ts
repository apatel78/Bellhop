import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, relative, sep } from "node:path";
import { Refusal, requestSchema, type Actions } from "../board/actions.js";
import type { Board } from "../board/board.js";
import { StartupError } from "../config/config.js";
import type { Log } from "../log.js";

const MAX_BODY = 64 * 1024;
const MAX_STREAMS = 20;
const KEEP_ALIVE_MS = 25_000;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

const HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; " +
    "manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export interface ServerOptions {
  board: Board;
  actions: Actions;
  /** The built app */
  uiFolder: string;
  /** The only name the app is reached by */
  host: string;
  /** The app's own address, as a browser sees it */
  origin: string;
  /** The only Tailscale login let in */
  login: string;
  log: Log;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Serves the app and its data. It must listen on 127.0.0.1 only: Tailscale Serve sits in front of it, removes
 * any login header a visitor made up, and adds the real one.
 */
export function createAppServer(o: ServerOptions): Server {
  const files = readUi(o.uiFolder);
  const streams = new Set<ServerResponse>();
  o.board.onChange(() => {
    for (const stream of streams) stream.write("data: changed\n\n");
  });

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const known = error instanceof HttpError;
      if (!known) o.log(`app request failed: ${(error as Error).stack ?? error}`);
      if (response.headersSent) return void response.destroy();
      // After a refused body, the rest of it is not worth reading.
      if (known && error.status === 413) response.setHeader("Connection", "close");
      json(response, known ? error.status : 500, { error: known ? error.message : "Bellhop hit an error. The details are in the server's log." });
    });
  });
  server.requestTimeout = 30_000;
  server.on("close", () => streams.forEach((stream) => stream.destroy()));

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(HEADERS)) response.setHeader(name, value);
    if (request.headers.host?.toLowerCase() !== o.host) throw new HttpError(403, "Wrong address.");
    const login = request.headers["tailscale-user-login"];
    if (typeof login !== "string" || login.toLowerCase() !== o.login.toLowerCase()) throw new HttpError(403, "Not for you.");

    const url = URL.parse(request.url ?? "/", "http://app");
    if (!url) throw new HttpError(400, "Bad address.");
    if (request.method === "POST") return act(request, response, url.pathname);
    if (request.method !== "GET") throw new HttpError(405, "Not allowed.");
    if (url.pathname === "/api/events") return stream(request, response);
    if (url.pathname.startsWith("/api/")) {
      const found = read(url);
      if (!found) throw new HttpError(404, "Bellhop does not have that.");
      return json(response, 200, found);
    }
    sendFile(response, url.pathname);
  }

  function read(url: URL): object | undefined {
    const number = (name: string) => {
      const value = Number(url.searchParams.get(name) ?? 0);
      if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, `Bad ${name}.`);
      return value;
    };
    switch (url.pathname) {
      case "/api/board":
        return o.board.board();
      case "/api/ticket":
        return o.board.ticket(url.searchParams.get("repo") ?? "", number("issue"));
      case "/api/ask":
        return o.board.ask(number("id"));
      case "/api/log":
        return o.board.log(number("job"), number("after"));
      case "/api/history":
        return o.board.history(number("days"));
      default:
        return undefined;
    }
  }

  /** Every change comes through here. The checks keep other websites from pressing the owner's buttons. */
  async function act(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    if (path !== "/api/action") throw new HttpError(404, "Bellhop does not have that.");
    if (request.headers.origin !== o.origin) throw new HttpError(403, "Wrong origin.");
    if (request.headers["x-bellhop"] !== "1") throw new HttpError(403, "Missing header.");
    if (request.headers["content-type"]?.toLowerCase() !== "application/json") throw new HttpError(415, "Send JSON.");

    let body: unknown;
    try {
      body = JSON.parse(await readBody(request));
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(400, "That is not JSON.");
    }
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, "Bellhop does not know that action.");
    try {
      json(response, 200, o.actions.handle(parsed.data.id, parsed.data.action));
    } catch (error) {
      throw error instanceof Refusal ? new HttpError(409, error.message) : error;
    }
  }

  /** Tells the app when to look again. It carries no data itself. */
  function stream(request: IncomingMessage, response: ServerResponse): void {
    if (streams.size >= MAX_STREAMS) throw new HttpError(503, "Too many open pages.");
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    response.write("data: hello\n\n");
    streams.add(response);
    const closed = o.board.watch();
    const alive = setInterval(() => response.write(": still here\n\n"), KEEP_ALIVE_MS);
    request.on("close", () => {
      clearInterval(alive);
      streams.delete(response);
      closed();
    });
  }

  function sendFile(response: ServerResponse, path: string): void {
    // The app's own pages, such as /ticket/owner/app/5, are all index.html.
    const name = files.has(path) ? path : extname(path) && !path.startsWith("/ticket/") ? undefined : "/index.html";
    if (!name) throw new HttpError(404, "Not found.");
    // Names of built files change with their content, so those can be kept.
    const cache = name.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    response.writeHead(200, { "Content-Type": TYPES[extname(name)] ?? "application/octet-stream", "Cache-Control": cache });
    response.end(files.get(name));
  }

  return server;
}

function json(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "That is too long.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads the whole app into memory, so no request ever names a file on disk. */
function readUi(folder: string): Map<string, Buffer> {
  if (!existsSync(join(folder, "index.html"))) throw new StartupError(`the app is not built: run "pnpm build" first`);
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return new Map(
    files.map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [`/${relative(folder, path).split(sep).join("/")}`, readFileSync(path)];
    }),
  );
}
