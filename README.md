<p align="center">
  <img src="media/icon.png" width="96" alt="">
</p>

<h1 align="center">Vox AI Guide</h1>

<p align="center">
  <b>See what your AI assistant costs you, what it reads, and what it leaks.</b><br>
  For Claude Code and GitHub Copilot in VS Code. 100% local.
</p>

<p align="center">
  <img src="media/screenshots/secrets.png" width="560" alt="The Vox AI sidebar: secrets found, fixes suggested, lines re-sent every turn, context size of the current chat">
</p>

---

## Three questions, answered at a glance

### 💸 How much am I spending?

A counter in the status bar shows how big your current chat has grown and what your next message will cost. Hover it to see what you have spent today.

It also tells you where the money goes. On the machine this project came from, **86% of the bill came from helper agents** quietly running on the most expensive model. One click fixes that.

### 🔑 Are my keys safe?

An API key in a config file can be sent to the AI on every message, or pushed to git for good. Vox AI finds those keys, tells you **how far each one went**, and what to do about it: hide it, or revoke it.

It also scans your chat history. Everything that crossed your screen is in it, including a `cat .env` from last month.

**A secret is never shown**, not even to you. Only its location is.

### 📄 What is my assistant actually reading?

Copilot and Claude Code each read their own instruction files, and they don't always agree. Vox AI lists every file, says which ones are really loaded, and how many lines are re-sent on every message.

---

## Fixes you understand

Every suggestion explains **why** before offering a button, and shows you the change before making it.

<p align="center">
  <img src="media/screenshots/fixes.png" width="720" alt="The Fixes tab: a suggested fix with its explanation and a Review button">
</p>

A few examples:

- **Run helper agents on a smaller model** so code searches stop costing Opus prices.
- **Make Copilot and Claude share one instruction file** instead of two that disagree.
- **Get answers without the filler.** No more preambles or closing summaries.
- **Let long chats compact themselves** before they get expensive.

---

## Alerts before the bill

<p align="center">
  <img src="media/screenshots/status-chats.png" width="520" alt="The status bar counter at 154k with a warning, and the list of recent chats with their size">
</p>

| | |
|---|---|
| 🔥 **Runaway spend** | Your AI is spending faster than $25 an hour, for example a loop or a swarm of agents. You know within minutes. |
| 📅 **Daily budget** | Set a daily limit. The status bar turns amber at 80% and red past it. |
| 💬 **Chat budget** | Set a limit for a single conversation. |
| 🧠 **Expensive helpers** | Helper agents are running on Opus. One click moves them to a smaller model. |
| ♻️ **Stale chat** | You come back to a long chat after a break and its cache has expired. Vox AI offers to compact it first, so you don't pay to re-read the whole thing. |

Budgets are off until you set them. Search **Vox AI** in VS Code settings.

---

## Private by design

- **Nothing leaves your machine.** No account, no telemetry, no network calls.
- **Nothing changes without your OK.** You see every change before it is written, and a backup is kept.
- **Deleting goes to the Trash.** You see exactly what will go before anything is deleted.

---

## Get started

```bash
code --install-extension plog.vox-ai-guide
```

Then click the **Vox AI** icon in the activity bar, or run **Vox AI: Diagnose my AI configuration** from the command palette.

Works in local, SSH, WSL and container windows. Claude Code is covered when it runs inside VS Code.

---

<p align="center">
  MIT license · <a href="https://github.com/plog/vox-ai-guide/issues">Report an issue</a> · <a href="CONTRIBUTING.md">Contribute</a>
</p>
