<div align="center">

<img src="docs/images/icon.svg" alt="Bellhop logo" width="96">

# Bellhop

**Run Claude Code from your phone, on a server you own.**

A private board for your GitHub issues. Ask a question or press Build, and get back an answer
or a pull request, on free hosting and the Claude subscription you already have.

![Status](https://img.shields.io/badge/status-in_development-d9a441)
[![License](https://img.shields.io/badge/license-MIT-6e1f2b)](LICENSE)

[How it works](#how-it-works) · [Features](#features) · [The board](#the-board) · [Cost](#cost) · [Security](#security) · [Install](docs/install.md) · [Roadmap](#roadmap)

</div>

> [!NOTE]
> Everything below is built and tested against a pretend GitHub and Claude, but Bellhop has not run on a real server yet.
> Expect rough edges in the [install guide](docs/install.md).

## How it works

![You press Build in the app, Claude Code works in a container on your server, Bellhop runs your checks, and a fresh Claude session reviews the result. If the checks pass you get a pull request; if they fail, a draft pull request.](docs/images/how-it-works.svg)

Bellhop reads your issues from GitHub about once a minute, and the app is reachable only from your own devices, so the
server never has to accept connections from the internet. You review and merge every pull request yourself.

## Features

| | |
| --- | --- |
| 📋 **One board** | Every open issue in the repos you list, from planning to merged, on your phone or laptop. |
| 💬 **Ask a question** | About one of your repos or anything else. The conversation stays on your server, not on GitHub. |
| 🗂️ **Plan first** | Claude asks what is unclear, then splits a big request into tickets. Nothing is built until you say so. |
| 🛎️ **Build from a button** | Turns a ticket into a branch, a commit and a pull request. |
| ✅ **Real checks** | Runs your own test command after Claude finishes. If it fails, you get a draft that says so. |
| 🔍 **A second look** | A fresh Claude session reviews each build before its pull request opens. |
| 🔔 **Notifications** | Your phone tells you when Claude has a question, a pull request is ready or something failed. |
| 📈 **History** | What each job took and how it ended, by Claude model and ticket size. |
| 🧮 **A queue that waits** | A daily limit, a time limit for each job, and a pause when your Claude plan runs out until it resets. |
| 🐋 **Works with Orca** | Watch jobs, join planning chats or take over a branch from [Orca](https://github.com/stablyai/orca). |

## The board

| Stage | What is there |
| --- | --- |
| **Planning** | Issues that aren't ready to build. Give one a size to move it on. |
| **Ready** | Waiting for you to press Build. The size picks the Claude model, and you can choose another. |
| **Building** | Queued, or being worked on |
| **Reviewing** | Being checked by a second Claude session |
| **PR open** | Waiting for you to merge, or to say what to fix |
| **Merged** | Merged in the last 7 days |

Anything waiting for you, such as a question from Claude or a failed job, is at the top of the page.

## Cost

Bellhop is designed to add **$0** to a paid Claude subscription.

| | |
| --- | --- |
| **Server** | An [Oracle Cloud Always Free](https://www.oracle.com/cloud/free/) VM, or any Linux machine with 4 GB of RAM that stays on. A [Windows PC](docs/windows.md) works for trying it |
| **Private access** | [Tailscale](https://tailscale.com/pricing) Personal, for non-commercial use |
| **Issues and pull requests** | GitHub Free |
| **Notifications** | Web Push, built into phones and browsers, with no account |
| **Claude** | Your own subscription and its usual limits, with no API key |

When you reach a plan limit, jobs wait instead of billing you, as long as paid usage credits are turned off in your
Claude account.

## Security

- **Only you.** The app lets in one Tailscale login. Bellhop touches only the repos you list.
- **Other people's words stay out.** If someone else wrote an issue, Claude sees its text only after you allow it.
- **You merge.** Bellhop never merges, never force pushes and never pushes to your base branch.
- **Nothing public.** The server has no open ports. The app works only on your own Tailscale network.
- **Quiet notifications.** They pass through Apple, Google, Mozilla or Microsoft, encrypted. They name the repo, the ticket number and what
  happened, never code or questions.
- **Contained.** Each job runs in its own container, which never gets your GitHub token.
- **Planning is separate.** Planning chats run outside a container, as a user that can't read Bellhop's own files. They hold a
  Claude token, and no GitHub token unless you add one.
- **No surprise bills.** A repo with settings that would switch Claude to paid API use is refused.

Claude can run any command inside its container or planning chat, and both hold a Claude token. List only repos you trust.

## Roadmap

- [x] Read GitHub
- [x] Job queue
- [x] Run Claude Code in containers
- [x] The app and board, and asking questions
- [x] Setup script and [install guide](docs/install.md)
- [x] Builds, checks, pull requests and fixes
- [x] Review before each pull request, notifications and history
- [x] Orca, planning chats and tickets from a plan
- [ ] First run on a real server and phone

To look around with made-up tickets and a pretend Claude, install [pnpm](https://pnpm.io), then run `pnpm install` and
`pnpm demo`.

It is written in TypeScript on Node, with SQLite, Docker and React.

## License

[MIT](LICENSE)

Bellhop is a personal project. It isn't made or endorsed by Anthropic.
