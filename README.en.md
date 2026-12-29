# Jarvis

[Русский](README.md)

[![Checks](https://github.com/ninezeroshine/jarvis/actions/workflows/check.yml/badge.svg)](https://github.com/ninezeroshine/jarvis/actions/workflows/check.yml) [![Version](https://img.shields.io/github/v/release/ninezeroshine/jarvis)](https://github.com/ninezeroshine/jarvis/releases) [![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) ![Windows 11](https://img.shields.io/badge/Windows-11-0078D4)

Jarvis is a local control panel that runs your projects with AI agents on subscriptions you already have: **Claude**, **ChatGPT** or **Gemini**. Any one of them is enough. With two or three, the work is split: for example, one writes code, another explores, a third reviews the result.

You talk to one assistant, Jarvis. It remembers all your projects but does not write code itself. It hands a task to a worker in the right project folder, gets a short report back and tells you the outcome. Its own conversation stays light, and the details stay where the work was done.

![A talk with Jarvis: it handed out two tasks and summed up the reports](docs/images/talk.png)

> Runs on Windows 11. **The interface is in Russian only for now.** macOS and Linux are not supported yet.

## What it does

- **Remembers projects.** A page per project, a task list and a decision log, all plain text files in a memory folder you can read and edit.
- **Delegates.** Coding, planning, exploration and review run as separate sessions, each in its project folder. Two workers never write to the same folder at once.
- **Splits work between subscriptions.** One screen shows who runs on what: role, program, model tier, reasoning effort. When a subscription hits its limit, the role waits for the reset or moves to the fallback you chose.
- **Asks before risky actions.** Deploys, pushes, deletions and access to servers or secrets stop at a card with buttons. Only you can change the access level.
- **Shows results.** Agents attach photos, videos, 3D models, PDFs, documents and finished pages to their replies, and they open right in the panel.
- **Works from your phone.** Fingerprint or Face ID sign-in, a lock after an hour, notifications. Through Tailscale or your own server; nothing is reachable from outside until you turn it on.
- **Tracks limits.** What is left on each subscription, usage per project, a forecast until the reset.
- **Watches versions.** When a program has a new release, the panel shows a notice with the command. It never installs anything by itself.

## Install

You need Windows 11, [Node.js](https://nodejs.org) 22.18 or later, [Git](https://git-scm.com) and at least one program you are signed in to:

| Subscription | Program | Install | Sign in |
|---|---|---|---|
| Claude (Pro, Max, Ultra) | Claude Code | `npm install -g @anthropic-ai/claude-code` | `claude auth login` |
| ChatGPT (Plus, Pro, Business) | Codex CLI | `npm install -g @openai/codex` | button in the Jarvis panel |
| Gemini (Google AI Pro, Ultra) | Antigravity CLI | [Google's guide](https://antigravity.google/docs/cli/install) | first run of `agy` |

```powershell
git clone https://github.com/ninezeroshine/jarvis.git Jarvis
cd Jarvis
powershell -ExecutionPolicy Bypass -File install.ps1
```

`install.ps1` checks Node, installs dependencies into the project folder, builds the panel and creates a `Jarvis` shortcut. It installs nothing system-wide. Then use the shortcut or run `npm start` in `app`; the panel opens at http://127.0.0.1:4780.

On first start the panel asks which subscriptions you have, which one is the main one and where your projects live. You can change all of it later in the settings.

## Update

When a new version is out, the panel shows a notice. In the repository folder:

```powershell
git pull
powershell -ExecutionPolicy Bypass -File install.ps1
```

Jarvis has to be off for this: the installer asks you to turn it off and waits. Start Jarvis again when it is done. Memory, settings and keys are stored elsewhere, so an update does not touch them. If the installation fails, the old packages stay in place: run the command again or go back to the previous version, the installer tells you how. Release notes are in [CHANGELOG.md](CHANGELOG.md) (in Russian).

## From your phone

«Настройки → Доступ издалека» (Settings → Remote access) takes you through three steps: connection, address, phone. Without a server of your own, use the free Tailscale app on the computer; the phone does not need it. With a Linux server and a domain, the panel gives you one command to paste on the server. The full guide is in [docs/phone.md](docs/phone.md) (in Russian).

The Tailscale way is experimental: it has not been tested on real Windows yet. iPhones and notification delivery to real phones have not been tested either.

## Screenshots

Projects: where each one stands and what is waiting for you.

![Projects screen](docs/images/projects.png)

Who runs on what: program, model and reasoning effort for each role.

![Roles screen](docs/images/roles.png)

The projects in the pictures are made up.

## Where things are stored

| What | Where |
|---|---|
| Jarvis memory: project pages, tasks, journal | `~/jarvis-memory` (can be changed in the settings) |
| Settings, run logs, keys (encrypted by Windows) | `%LOCALAPPDATA%\Jarvis` |
| Separate Codex and Antigravity profiles, your MCP servers | `~/.jarvis` |

To remove Jarvis, delete these folders and the repository folder.

## Security

The core listens on `127.0.0.1` only and rejects requests from other sites. It does run agents that read and change files on your computer, so treat it like a terminal, not like a website. Do not expose port 4780: it has no sign-in. From a phone, connect only through remote access, which has its own port and a fingerprint sign-in. See [SECURITY.md](SECURITY.md) (in Russian).

## Subscriptions and provider rules

Jarvis is an independent project. It is not affiliated with or endorsed by Anthropic, OpenAI or Google.

Jarvis starts the official programs of these companies on your computer, where you signed in yourself. It does not read, store or send their tokens and does not modify the programs. Whether this use is allowed is decided by the terms of your subscription, and those change:

- **Anthropic** asks developers who build products on the Agent SDK to use an API key instead of a subscription login. The rules do not say directly whether that covers a local tool you run for yourself. Read the [terms](https://code.claude.com/docs/en/legal-and-compliance) and decide.
- **OpenAI** allows ChatGPT sign-in for local tools through Codex. It is not meant for services you host for others.
- **Google** allows use through the unmodified Antigravity CLI.

Do not give other people access to your Jarvis and do not turn it into a service.

## Development

```powershell
cd app
npm run check      # types and core self-checks
npm run dev:core   # core with restart on change
npm run dev:web    # panel with hot reload at http://127.0.0.1:4781
```

The code comments, docs and agent rules are in Russian. Start with [PROJECT.md](PROJECT.md), [docs/models.md](docs/models.md) (which model for which role), [CLAUDE.md](CLAUDE.md) and [docs/boundaries](docs/boundaries).

License: [MIT](LICENSE). The Claude Agent SDK is installed as a dependency under Anthropic's own terms.
