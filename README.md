<p align="center">
  <img src="packages/desktop/build/icon.svg" alt="Siming (司命)" width="120" height="120">
</p>
<h1 align="center">Siming Wenyou (司命·文游)</h1>
<p align="center">
  A desktop workbench for grand-strategy text roleplay and alternate-history campaigns.<br>
  Trace campaign records back to their sources, import group chats, run the map and draft policy documents.
</p>
<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/anyu0804/siming-wenyou?style=flat-square" alt="License"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/releases"><img src="https://img.shields.io/github/v/release/anyu0804/siming-wenyou?style=flat-square" alt="Release"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/anyu0804/siming-wenyou/ci.yml?label=CI&style=flat-square" alt="CI"></a>
  <a href="https://github.com/anyu0804/siming-wenyou/actions/workflows/wenyou-release.yml"><img src="https://img.shields.io/github/actions/workflow/status/anyu0804/siming-wenyou/wenyou-release.yml?label=Release%20Build&style=flat-square" alt="Release Build"></a>
  <img src="https://img.shields.io/badge/version-v0.5.10-C83E37?style=flat-square" alt="Version v0.5.10">
  <img src="https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=nodedotjs&style=flat-square" alt="Node >=22.19">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square" alt="Windows | macOS | Linux">
</p>
<p align="center">
  <a href="README.md">English</a> | <a href="README.zh.md">简体中文</a>
</p>

---

## Why Siming

The hard part of a long campaign isn't writing the setting. It's keeping the books.

Forty turns in, nobody remembers which policy took effect or which battle report was final, and checking means scrolling through weeks of group chat. Dump the whole chat into an LLM and it will happily treat a draft as a ruling, or mix up events from different turns.

Siming keeps each campaign as local files. The setting dossier, the map state and the policy documents all live in one world folder. When you see a key fact, click its source and you're back at the original chat message.

Website (Chinese): <https://anyu0804.cv/>

## 0.5.9 · Security hardening, performance and mobile companion fixes

- **Safer chat file links and web fetching.** Local file links clicked inside chat now stay within the active working directory, block remote network shares and Windows alternate data streams, and reveal scripts or executables in the file manager instead of launching them. Built-in `webfetch` now validates resolved addresses at connection time to prevent DNS rebinding while keeping proxy compatibility.
- **Smoother daily use.** Sidebar resizing, search typing and startup verification no longer trigger redundant state writes; the SQLite session catalog now writes in WAL mode with batched transactions; and LAN streaming avoids rescanning every loaded session on each event.
- **Mobile companion draft retention.** Incoming streaming updates on the LAN mobile page now update message text in place without clearing your draft or stealing focus, prevent duplicate sends on slow networks, allow landscape orientation, and improve light-mode button contrast.

## 0.5.8 · Read Word, Excel, PDF and PowerPoint files

In a local session, use **Add document** beside the message box to select one or more files. You can also drop files or paste their paths. Selecting files adds references to the draft. After you send the message, Siming uses the existing file permissions to extract text locally and passes the requested content to the selected model.

- Word (DOCX) preserves paragraphs, line breaks, tables and footnotes. Image placeholders include descriptions when available.
- Excel (XLSX) identifies sheets, rows and cells. PDF and PowerPoint (PPTX) include page or slide numbers.
- The reader can continue through long documents in sections. Campaign archive lookups also support all four formats. Scans require OCR first. Save older DOC, XLS and PPT files in their modern formats before reading.

## 0.5.7 · Adjustable subscription context

Under Settings → Models → Local subscriptions, enable a signed-in Codex CLI or Antigravity CLI. Each defaults to 256K (256,000 tokens). Enter a new size in K and save, or restore the default. Actual capacity depends on your account and model.

The selected CLI handles sign-in and receives the conversation text and tool results needed for each request. Gemini integration has only been tested with offline fixtures.

## 0.5.5 · Preview chat messages before starting a world

- Drop multiple TXT, JSON or JSONL files into the new world dialog to preview parsed messages before importing. File import also works when direct QQ access is unavailable.
- Briefings show unreported and newly added messages separately. Copy a source ID or read a quoted message in context.
- Use the policy menu to switch documents, locate the current file or export to Word.

## 0.5.4 · New app icon and Source Han Serif for policies

Look for the white curved S on a black background in the installer, on your desktop and on the mobile companion page.

The policy preview and newly generated Word documents now use Source Han Serif SC (思源宋体). Install the font on the device you use for reading. Existing files retain their formatting.

## 0.5.2 · Campaign desk layout and map view

In narrow windows, long model names shorten to keep the Send button full size. Footnotes stay with the end of the sentence, and the inbox and source drawers now have opaque backgrounds. Maps open with the entire image in view. The archive lists excerpts, eras and turn numbers when available.

The campaign desk now takes up about two thirds of the workspace, with chat on the right. Select **对话为主** to switch back to a larger chat pane. Siming remembers your choice.

- **Start with a campaign.** Select **打开示例世界** to open a writable copy of the demo. Read the archives, trace a report or use the sandbox without a model key.
- **Check the record.** Hover over a numbered footnote for the speaker and original message. Select it to read the surrounding discussion.
- **Use the map.** Open one tool drawer at a time for theaters, units, brushes, annotations or battles. Preview an existing map before turning it into a theater.
- **Resume a world.** Open the existing campaign directory directly. For a new campaign, choose a source and then set up the archive.

## What it does

### Chat archive with sources

Import group chat logs and Siming builds a setting dossier and a chronicle. Hover over a footnote to see the original message or select it to read the surrounding discussion. If one group has run several campaigns, each gets its own archive.

- On Windows with the new desktop QQ (9.9+), Siming syncs read-only from the local client and never modifies QQ's data.
- With legacy QQ, TIM, macOS or Linux, import chat logs you've already exported (`.txt` / `.json`). Importing doesn't spend any model tokens.

### Offline strategy map

The map works without internet. Import an Azgaar `.map` file, or lay a hex grid over any image. Repaint a state and its cities change owner with it; drag a slider to compare two map snapshots.

### Policy desk

Draft policies in plain paragraphs, preview them on a paper-style page, and export a Word document (`.docx`) in Source Han Serif SC.

### Bring your own model

Use DeepSeek, OpenAI, Gemini, Anthropic and others, a compatible relay URL, or a supported subscription sign-in, plus MCP tools. Your archive stays on your machine; when you call a cloud model, the content for that task is sent to the provider you picked.

## How chat becomes chronicle

Settled facts and open proposals are stored separately, so you can tell them apart when you go back to check.

| Layer | What it holds | What it's for |
| --- | --- | --- |
| L0 Raw evidence | Original chat messages, plus where reading last stopped | The next sync picks up from there |
| L1 Situation briefs | Recent changes, logged turn by turn | Unsettled proposals are marked as drafts |
| L2 Setting & chronicle | Confirmed rulings | Check this before the next turn or the next policy |

---

## Download

Installers are on [GitHub Releases](https://github.com/anyu0804/siming-wenyou/releases), each with a `SHA256SUMS` file. Windows and macOS builds need no separate Python or Git; Linux currently has to be built from source.

| System | File | Notes |
| --- | --- | --- |
| Windows x64 | `Siming-Setup-<version>-x64.exe` | Installer, adds a 「司命」 desktop shortcut |
| Windows x64 | `Siming-Portable-<version>-x64.zip` | Portable; extract fully, then run `Siming.exe` (not from inside the archive) |
| macOS (Apple Silicon) | `Siming-<version>-mac-arm64.dmg` | |
| macOS (Intel) | `Siming-<version>-mac-x64.dmg` | |
| Linux x64 | Build your own `.AppImage` | `node scripts/wenyou-release/build-installer.mjs --platform linux`; Ubuntu 22.04+ needs `libfuse2` |

## FAQ

**Do I need Python or Git?**
No. Chat sync, the map and Word export work out of the box. You only need Git for the branch switcher in the bottom-left corner or to build from source.

**Does syncing change my QQ data?**
No. On Windows, sync only reads the local records and never writes to QQ's database. If old messages are only on your phone, use QQ's backup and restore to get them onto the PC first.

**My QQ data isn't on the C: drive.**
Siming looks for QQ folders moved to D:, E: and so on, or you can pick the folder yourself.

**Windows security warning or antivirus false positive?**
Make sure the installer came from this repo's Releases page and matches `SHA256SUMS`. If it matches and is still blocked, post a screenshot and the version in [Issues](https://github.com/anyu0804/siming-wenyou/issues). For SmartScreen, click "More info → Run anyway". If QQ runs as Administrator, run `Siming.exe` as Administrator for the first sync. If `msvcp140.dll` is missing, install the Microsoft Visual C++ 2015–2022 Redistributable (x64).

**macOS says the app can't be verified or is damaged?**
It isn't notarized yet. After dragging Siming into Applications, go to System Settings → Privacy & Security and click "Open Anyway", or run:

```bash
xattr -cr "/Applications/Siming.app"
```

**Is it free?**
Siming is MIT-licensed and the software costs nothing. Model calls are billed by whichever API provider or subscription you connect.

---

## Development & Architecture

Prerequisites: **Node.js >= 22.19**. If Electron binary downloads are slow in China, set `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` first.

```bash
npm install
npm run dev
```

This repository is a monorepo composed of four packages: `packages/shared` (IPC & Wenyou domain contracts), `packages/backend` (the sole Pi SDK importer and Wenyou campaign engine), `packages/desktop` (Electron + React 19 + Tailwind 4 + Zustand desktop workbench), and `packages/pixi-sandbox` (offline Pixi.js 8 strategic & tactical sandbox).

Recommended local verification gates before opening a PR:

```bash
npm run check:paths   # Repository-wide anti-doxxing & hardcoded local path gate
npm run repo:guard    # Offline GitHub anti-lockout workflow & ruleset verification
npm run typecheck     # Workspace-wide strict TypeScript check
npm run test          # Release contract tests & Vitest workspace suites
```

### Documentation Map

- **[DIRECTORY_INDEX.md](DIRECTORY_INDEX.md)** — Authoritative repository directory map, four-package source index, release toolchain, and Vault directory layout
- **[docs/INDEX.md](docs/INDEX.md)** — Developer topic map, Wenyou workbench code entry points, and base runtime guides
- **[ACCEPTANCE.md](ACCEPTANCE.md)** — Protocol security, sandbox isolation, map contract, and cross-platform troubleshooting criteria
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — Contribution workflow, coding conventions, pre-PR gates, and releasing guide
- **[SECURITY.md](SECURITY.md)** — Private vulnerability reporting, credential boundaries, and Vault isolation scope

---

## Acknowledgments & Disclaimer

- **Siming (司命)** (maintained by **安钰**) is built upon the open-source **[`Jaxton07/percho`](https://github.com/Jaxton07/percho)** (MIT License) desktop foundation. The upstream [LICENSE](LICENSE) and attribution are preserved in full.
- Powered by **[`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)** (Pi SDK). This is an independent community project and is **not** affiliated with or endorsed by the Pi team (earendil-works).
- The built-in tactical sandbox uses Pixi.js 8 and maintains `.map` format compatibility with Azgaar Fantasy Map Generator.

## License

[MIT](LICENSE)
