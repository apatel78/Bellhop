import "@fontsource/noto-sans/latin-400.css";
import "@fontsource/noto-sans/latin-600.css";
import "@fontsource/noto-sans-mono/latin-400.css";
import "@fontsource/noto-sans-mono/latin-600.css";
import "@fontsource/noto-serif/latin-700.css";
import "./style.css";
import { Component, StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Board } from "./board.tsx";
import { History } from "./history.tsx";
import { Notifications } from "./notifications.tsx";
import { Ask, Ticket } from "./pages.tsx";

function App() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const moved = () => setPath(location.pathname);
    addEventListener("popstate", moved);
    return () => removeEventListener("popstate", moved);
  }, []);

  const ask = /^\/ask\/(\d+)$/.exec(path);
  if (ask) return <Ask key={path} id={Number(ask[1])} />;
  const ticket = /^\/ticket\/([^/]+\/[^/]+)\/(\d+)$/.exec(path);
  if (ticket) return <Ticket key={path} repo={ticket[1]!} issue={Number(ticket[2])} />;
  if (path === "/history") return <History />;
  if (path === "/notifications") return <Notifications />;
  return <Board />;
}

/** If a page breaks, says so instead of going blank. */
class Guard extends Component<{ children: ReactNode }, { broken: boolean }> {
  state = { broken: false };
  static getDerivedStateFromError() {
    return { broken: true };
  }
  render() {
    if (!this.state.broken) return this.props.children;
    return (
      <main className="empty-page">
        This page broke. Your work on the server is fine.
        <a href="/">Back to the board</a>
      </main>
    );
  }
}

createRoot(document.getElementById("app")!).render(
  <StrictMode>
    <Guard>
      <App />
    </Guard>
  </StrictMode>,
);
