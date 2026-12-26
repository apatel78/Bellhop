<div align="center">

<img src="docs/images/icon.svg" alt="Bellhop logo" width="96">

# Bellhop

**Run Claude Code from your phone, on a server you own.**

Comment `/bellhop` on a GitHub issue and get back a pull request, a plan or an answer,
for one person, on free hosting and the Claude subscription you already have.

![Status](https://img.shields.io/badge/status-in_design-d9a441)
[![License](https://img.shields.io/badge/license-MIT-6e1f2b)](LICENSE)

[How it works](#how-it-works) · [Features](#features) · [Commands](#commands) · [Cost](#cost) · [Security](#security) · [Roadmap](#roadmap)

</div>

> [!NOTE]
> Bellhop is designed but not built yet. There is nothing to install today. This page describes what it will do, and
> the [roadmap](#roadmap) shows how far along it is.

## How it works

```mermaid
flowchart LR
    A["You comment<br/>/bellhop build"] --> B["Bellhop picks it up<br/>from GitHub"]
    B --> C["Claude Code works<br/>in a container"]
    C --> D["Bellhop runs<br/>your checks"]
    D -->|pass| E["Pull request"]
    D -->|fail| F["Draft pull request"]
```

Bellhop checks GitHub about once a minute, so the server never has to accept connections from the internet. You review
and merge every pull request yourself.

## Features

| | |
| --- | --- |
| 🛎️ **Build from a comment** | Turns an issue into a branch, a commit and a pull request. |
| 🗂️ **Plan big requests** | Splits one request into as many as eight issues. Nothing is built until you say go. |
| 💬 **Ask a question** | Writes the answer back on the issue, with no branch or pull request. |
| ✅ **Real checks** | Runs your own test command after Claude finishes. If it fails, you get a draft that says so. |
| 🔧 **Fix rounds** | Comment on the pull request to have Claude take another pass on the same branch. |
| 📚 **Many repos** | One server, one queue and one daily limit for every repo you list. |
| 📱 **Phone app** | A private job board with live progress, run logs, check results and plan approval. |

## Commands

Post one as a new comment. Anything after the command is passed along as notes.

| Command | What it does |
| --- | --- |
| `/bellhop build [notes]` | Implement this issue and open a pull request |
| `/bellhop plan [notes]` | Split this request into smaller issues |
| `/bellhop go` | Build the issues from a plan |
| `/bellhop run [notes]` | Do a non-code task and write back the answer |
| `/bellhop fix <notes>` | Change an open Bellhop pull request |
| `/bellhop retry [notes]` | Try the last blocked, failed or stopped job again |
| `/bellhop stop` | Cancel a queued or running job |
| `/bellhop status` | Show where the job stands |

`run` works in a separate inbox repo you choose. `build`, `go` and `fix` work in your code repos.

## Cost

Bellhop is designed to add **$0** to a paid Claude subscription.

| | |
| --- | --- |
| **Server** | An [Oracle Cloud Always Free](https://www.oracle.com/cloud/free/) VM, or any Linux machine with 4 GB of RAM that stays on |
| **Private access** | [Tailscale](https://tailscale.com/pricing) Personal, for non-commercial use |
| **Issues and pull requests** | GitHub Free |
| **Claude** | Your own subscription and its usual limits, with no API key |

When you reach a plan limit, jobs wait instead of billing you, as long as paid usage credits are turned off in your
Claude account.

## Security

- **Only you.** Commands from any other GitHub account are ignored, and so is any repo you haven't listed.
- **You merge.** Bellhop never merges, never force pushes and never pushes to your base branch.
- **Nothing public.** The server has no open ports. The phone app works only on your own Tailscale network.
- **Contained.** Each job runs in its own container, which never gets your GitHub token.
- **Read-only app server.** It can show jobs but can't start or change them. The app sends commands through GitHub, as you.

Claude can run any command inside its container, and that container holds your Claude token. List only repos you trust.

## Roadmap

- [ ] Read commands from GitHub
- [ ] Job queue and status reports
- [ ] Run Claude Code in containers
- [ ] Checks, pull requests, fix and stop
- [ ] Plans and linked issues
- [ ] Phone app
- [ ] Setup script and install guide

It will be written in TypeScript on Node, with SQLite, Docker and React.

## License

[MIT](LICENSE)

Bellhop is a personal project. It isn't made or endorsed by Anthropic.
