// Uses the app in a real browser, at phone and laptop width, against the demo's pretend GitHub, Claude and Orca.
// Fails on an error in the console, a page wider than the screen, or a button that does not do its work.
// Run "pnpm check-screens" for all of it, or "pnpm check-screens plan fix" for those only. Leaves screenshots in a temporary folder.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

const PHONE = { width: 390, height: 844 };
const SMALL_PHONE = { width: 360, height: 740 };
const LAPTOP = { width: 1440, height: 900 };
const HABITS = "/ticket/sam/habit-tracker/";
const SITE = "/ticket/sam/portfolio-site/";
const FIRST_PORT = 4750;
const shots = mkdtempSync(join(tmpdir(), "bellhop-screens-"));

const demos = [];
process.once("exit", () => demos.forEach((demo) => demo.kill()));

/** One flow, with a demo and a browser window of its own. */
class Visit {
  problems = [];
  windows = [];
  expected = []; // console errors that belong to the flow

  constructor(name, port, browser) {
    Object.assign(this, { name, browser, url: `http://localhost:${port}` });
    this.demo = spawn(process.execPath, [join(import.meta.dirname, "demo.ts")], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
    this.demo.stdout.on("data", (text) => (this.isOpen ||= String(text).includes("Bellhop is open")));
    demos.push(this.demo);
    this.demo.stderr.on("data", (text) => (this.said = `${this.said ?? ""}${text}`));
  }

  async ready() {
    for (let i = 0; i < 100; i++) {
      if (this.demo.exitCode !== null) throw new Error(`the demo stopped: ${this.said}`);
      if (this.isOpen) return; // its own word: another demo may hold the port
      await sleep(200);
    }
    throw new Error("the demo did not start");
  }

  async open(path, viewport = PHONE, { userAgent, before } = {}) {
    const context = await this.browser.newContext({ viewport, deviceScaleFactor: 1.3, ...(userAgent ? { userAgent } : {}) });
    this.windows.push(context);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const problem = (text) => {
      // The computer went to sleep, which says nothing about the app.
      if (!text.includes("ERR_NETWORK_IO_SUSPENDED") && !this.expected.some((one) => text.includes(one))) this.problems.push(text);
    };
    page.on("console", (message) => ["error", "warning"].includes(message.type()) && problem(message.text()));
    page.on("pageerror", (error) => problem(String(error)));
    await before?.(page);
    await page.goto(this.url + path);
    return page;
  }

  async snap(page, name, fullPage = true) {
    await sleep(300); // let the last change settle
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (over > 0) this.problems.push(`${name} is ${over} px wider than the screen`);
    await page.screenshot({ path: join(shots, `${this.name}-${name}.png`), fullPage });
  }

  must(right, what) {
    if (!right) this.problems.push(what);
  }

  /** The windows first, or they would report that the server went away. */
  async end() {
    await Promise.all(this.windows.map((context) => context.close()));
    await this.stopDemo();
  }

  async stopDemo() {
    if (this.demo.exitCode !== null) return;
    const ended = new Promise((resolve) => this.demo.once("exit", resolve));
    this.demo.kill();
    await ended;
  }
}

const button = (page, name) => page.getByRole("button", { name, exact: true });
/** Changes what the server says about the board. */
const board = (change) => (page) =>
  page.route("**/api/board", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    change(json);
    await route.fulfill({ response, json });
  });

const flows = {
  async build(v) {
    const page = await v.open(`${HABITS}13`);
    await button(page, "Build").click();
    await page.getByText("edit change.md").waitFor();
    await v.snap(page, "building");
    await page.locator(".steps .running", { hasText: "A second look" }).waitFor();
    const list = await v.open("/");
    await list.getByRole("button", { name: /^Reviewing 1/ }).click();
    await v.snap(list, "board-reviewing", false);
    await page.getByRole("region", { name: "Review", exact: true }).waitFor();
    await v.snap(page, "built");

    await button(page, "Show log").click();
    const log = page.getByLabel("Run log");
    await log.getByText("npm ci").waitFor();
    await button(page, "check").click();
    v.must((await log.innerText()).includes("npm test"), "the log's check filter hides the check");
    v.must(!(await log.innerText()).includes("npm ci"), "the log's check filter shows the setup");
    await v.snap(page, "log-filter");
    await button(page, "all").click();
    await log.getByText("npm ci").waitFor();

    await button(page, "File it").click();
    await button(page, "Filed").waitFor();
    await page.goto(`${v.url}/history`);
    await page.locator(".jobs li").first().waitFor();
    await v.snap(page, "history");
    await button(page, "7 days").click();
    await page.locator(".jobs li").first().waitFor();
    const laptop = await v.open("/history", LAPTOP);
    await laptop.locator(".jobs li").first().waitFor();
    await v.snap(laptop, "history-laptop");
  },

  async question(v) {
    const page = await v.open(`${HABITS}9`);
    await button(page, "Build").click();
    await button(page, "Its own switch").waitFor();
    await v.snap(page, "asked");
    await button(page, "Its own switch").click();
    await page.getByText("Claude also noticed").waitFor();
  },

  async fix(v) {
    const page = await v.open(`${SITE}7`);
    await button(page, "Build").click();
    await page.getByText("1 failed, 23 passed").first().waitFor();
    v.must((await page.getByRole("region", { name: "Review", exact: true }).count()) === 0, "a build with failing checks was reviewed");
    await v.snap(page, "checks-fail");
    await page.locator(".composer textarea").fill("Give the photo a description");
    await button(page, "Fix").click();
    await page.getByText("24 passed").first().waitFor();
    await v.snap(page, "fixed");
  },

  async ask(v) {
    const page = await v.open("/");
    await page.getByLabel("What do you need?").fill("Which database is best?");
    await button(page, "Ask").click();
    await button(page, "Speed").click();
    await page.getByText("pretend answer").waitFor();
    await v.snap(page, "answered");
  },

  async board(v) {
    const page = await v.open("/");
    await page.locator(".card").first().waitFor();
    await v.snap(page, "phone", false);
    await page.getByLabel("Repo to show").selectOption("sam/portfolio-site");
    const repos = await page.locator(".card .repo").allInnerTexts();
    v.must(repos.length > 0 && repos.every((name) => name === "portfolio-site"), "the repo filter shows another repo");
    const laptop = await v.open("/", LAPTOP);
    await laptop.locator(".card").first().waitFor();
    await v.snap(laptop, "laptop");

    const stranger = await v.open(`${HABITS}17`);
    v.must((await stranger.locator(".raw").innerText()).includes("a hidden note"), "someone else's hidden text is not shown");
    await v.snap(stranger, "stranger");
    await button(stranger, "Use this text").click();
    await button(stranger, "Use this text").waitFor({ state: "detached" });
  },

  async trouble(v) {
    v.expected = ["409"]; // the plan it tries again is made up
    const page = await v.open("/", PHONE, {
      before: board((json) => {
        json.pause = { reason: "LOW_DISK" };
        json.filing = [{ id: 1, repo: json.repos[0], title: "Send the reminder", error: "GitHub did not accept the text.", job: 7 }];
      }),
    });
    await page.getByText("under 5 GB of space left").waitFor();
    const refused = page.locator(".card", { hasText: "Not filed" });
    await button(refused, "Remove").waitFor();
    await v.snap(page, "paused-and-refused");
    const sent = page.waitForRequest((request) => request.method() === "POST");
    await button(refused, "Try again").click();
    v.must((await sent).postDataJSON().action.kind === "refile", "Try again does not send the tickets again");
  },

  async unreachable(v) {
    v.expected = ["net::ERR_"];
    const open = await v.open("/");
    await open.locator(".card").first().waitFor();
    await v.stopDemo();
    await open.getByLabel("What do you need?").fill("Hello");
    await open.getByText("Can't reach Bellhop").first().waitFor({ timeout: 45_000 });
    v.must((await open.locator(".card").count()) > 0, "the board is gone while the server cannot be reached");
    await v.snap(open, "unreachable", false);
  },

  async notify(v) {
    // Stands in for the phone's own push service, which a test browser does not have.
    const pretendPush = () => {
      let subscription = null;
      let permission = "default";
      const endpoint = "https://fcm.googleapis.com/fcm/send/pretend";
      Object.defineProperty(Notification, "permission", { get: () => permission });
      Notification.requestPermission = async () => (permission = "granted");
      PushManager.prototype.getSubscription = async () => subscription;
      PushManager.prototype.subscribe = async () =>
        (subscription = {
          endpoint,
          options: { applicationServerKey: null },
          toJSON: () => ({ endpoint, keys: { p256dh: "a", auth: "b" } }),
          unsubscribe: async () => ((subscription = null), true),
        });
    };
    const page = await v.open("/", PHONE, { before: (page) => page.addInitScript(pretendPush) });
    await page.getByRole("link", { name: "Notifications" }).click();
    await button(page, "Turn on").click();
    await button(page, "Send a test").click();
    await v.snap(page, "on");
    v.must((await page.locator(".problem").count()) === 0, "the test notification was refused");
    const worker = await page.evaluate(async () => (await navigator.serviceWorker.ready).active?.scriptURL);
    v.must(worker?.endsWith("/sw.js"), "there is no service worker");
    // What the worker says when a notification is tapped
    await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { open: "/history" } })));
    await page.getByRole("heading", { name: "History" }).waitFor();

    const iphone = await v.open("/notifications", PHONE, {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)",
      before: (page) => page.addInitScript(() => delete window.PushManager),
    });
    await iphone.getByText("Add to Home Screen").waitFor();
    await v.snap(iphone, "iphone-tab");
  },

  async plan(v) {
    const page = await v.open(`${HABITS}12`);
    await button(page, "Plan").click();
    const reply = async (question, answer) => {
      await page.getByText(question).waitFor();
      await button(page, "Make tickets").waitFor();
      await page.getByLabel("Reply to Claude").fill(answer);
      await button(page, "Send").click();
    };
    await page.getByText("when does a day end").waitFor();
    await v.snap(page, "question");
    await reply("when does a day end", "Midnight is fine");
    await reply("How many reminders a day", "One");
    await page.getByText("The plan", { exact: true }).waitFor();
    await button(page, "Make tickets").click();
    await page.getByRole("heading", { name: "3 tickets" }).waitFor();
    await v.snap(page, "tickets");
    await button(page, "Edit").nth(1).click();
    await page.getByLabel("Title").fill("Show the streak next to each habit");
    await v.snap(page, "edit");
    await button(page, "Done").click();
    await button(page, "Leave out").nth(2).click();
    await button(page, "File 2 tickets").waitFor();
    await button(page, "Put back").click();
    await button(page, "File 3 tickets").click();
    await button(page, "Build all").click();
    await button(page, "Stop all").waitFor();
    await v.snap(page, "building-all");
    const laptop = await v.open("/", LAPTOP);
    await laptop.locator(".children").first().waitFor();
    await v.snap(laptop, "laptop");
    await button(page, "Stop all").click();
    await button(page, "Build all").waitFor();
  },

  async orca(v) {
    const page = await v.open(`${SITE}5`);
    await button(page, "Take over").click();
    await button(page, "Hand back").waitFor();
    v.must((await button(page, "Fix").count()) === 0, "Fix is offered on a branch that is taken over");
    await v.snap(page, "taken");
    await button(page, "Hand back").click();
    await button(page, "Take over").waitFor();
    await button(page, "Fix").waitFor();

    const small = await v.open("/", SMALL_PHONE);
    await small.getByLabel("What do you need?").fill("Export my data");
    await v.snap(small, "composer", false);
    await small.locator(".composer").getByRole("button", { name: "Plan" }).click();
    await small.getByRole("link", { name: "Export my data" }).first().click();
    await small.getByText("when does a day end").waitFor();
    await button(small, "End planning").click();
    await small.getByRole("button", { name: "Show the chat" }).click();
    await small.getByText("when does a day end").waitFor();
  },
};

const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !(name in flows));
if (unknown.length > 0) {
  console.error(`There is no ${unknown.join(", ")}. There is: ${Object.keys(flows).join(", ")}`);
  process.exit(1);
}

/** The browser Playwright knows, or else the Chrome on this computer. */
const browser = await chromium.launch().catch(() =>
  chromium.launch({ channel: "chrome" }).catch(() => {
    console.error("There is no browser to use. Get one with: pnpm exec playwright-core install chromium-headless-shell");
    process.exit(1);
  }),
);
const results = await Promise.all(
  Object.entries(flows)
    .filter(([name]) => wanted.length === 0 || wanted.includes(name))
    .map(async ([name, flow], i) => {
      const visit = new Visit(name, FIRST_PORT + i, browser);
      try {
        await visit.ready();
        await flow(visit);
      } catch (error) {
        visit.problems.push(error.message.split("\n").slice(0, 4).join(" "));
      } finally {
        await visit.end();
      }
      console.log(visit.problems.length === 0 ? `ok    ${name}` : `WRONG ${name}\n${visit.problems.map((one) => `      ${one}`).join("\n")}`);
      return visit.problems.length === 0;
    }),
);
await browser.close();
console.log(`Screenshots: ${shots}`);
process.exitCode = results.every(Boolean) ? 0 : 1;
