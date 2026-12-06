# Contributing to Siming (司命)

Thanks for your interest in contributing to [`anyu0804/siming-wenyou`](https://github.com/anyu0804/siming-wenyou)! This document covers the development workflow, mandatory privacy/safety gates, and architectural conventions that keep the codebase maintainable.

For a complete file-by-file map and developer navigation, start with [DIRECTORY_INDEX.md](DIRECTORY_INDEX.md), [docs/INDEX.md](docs/INDEX.md), and [ACCEPTANCE.md](ACCEPTANCE.md).

## Getting started

1. Fork [`https://github.com/anyu0804/siming-wenyou`](https://github.com/anyu0804/siming-wenyou) and clone your fork.
2. Install **Node.js >= 22.19**.
3. Install dependencies and start the desktop workbench:

```bash
npm install
npm run dev
```

If you are in China and the Electron binary download stalls, set `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` first.

## Pull request workflow

1. Create a branch from `main` (`feat/...`, `fix/...`, `docs/...`).
2. Make your changes within a focused scope.
3. **Mandatory pre-commit & pre-PR gates** — run these locally before pushing:

```bash
npm run check:paths   # 防开盒与本机路径脱敏门禁（严禁出现真实姓名、OS 用户名或本机盘符绝对路径）
npm run repo:guard    # 云端防锁死规则与工作流静态门禁（configure-github-repo.mjs --verify）
npm run lint          # 本地 Biome 格式化与代码风格检查（CI 不自动执行，提交前请在本地自检）
npm run typecheck     # 全工作区 TypeScript 类型检查
npm run test          # 发布门禁与全工作区单元测试
```

When modifying `packages/pixi-sandbox/`, also run `npm --prefix packages/pixi-sandbox run test:ci` and `npm --prefix packages/pixi-sandbox run build:desktop`.

4. Open a PR against `main` in [`anyu0804/siming-wenyou`](https://github.com/anyu0804/siming-wenyou/pulls). `Siming CI` (`.github/workflows/ci.yml`) runs the automated gate suite — path sanitization (`check:paths`), cloud anti-lockout verification (`repo:guard`), `pixi-sandbox` pure-Node unit tests (`test:ci`) and desktop build, workspace TypeScript `typecheck`, release & `wenyou-release` script tests (`test:release` + `scripts/wenyou-release/*.test.mjs`), and workspace unit tests (`npm run test --workspaces --if-present`) — and must be green before merge (`npm run lint` remains a local code-style check command).
5. PRs are merged with squash merge — please write a clear Conventional Commit PR title, since it becomes the squashed commit message.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat: ...`, `fix: ...`, `refactor: ...`, `docs: ...`, `test: ...`, `chore: ...`.

## Project conventions

These are hard-won invariants — please follow them strictly:

- **Privacy & path sanitization (`npm run check:paths`)**: Never hardcode personal names, OS usernames, or local workspace drive paths in code, docs, tests, or commit messages. Always use relative paths, `~`, `%APPDATA%`, `%USERPROFILE%`, `<workspace>`, or runtime APIs (`os.homedir()`).
- **Cloud anti-lockout hygiene (`npm run repo:guard`)**: Every normal GitHub Actions job with `steps:` must declare an explicit `timeout-minutes <= 60` (reusable workflow caller jobs using `uses:` must omit `timeout-minutes` per GitHub Actions schema). Keep `.github/CODEOWNERS` aligned with `@anyu0804` and preserve `disableAutoUpdate: true` / `publish: null` in `packages/desktop/electron-builder.wenyou.yml`.
- **Formatting** is enforced by Biome: tabs, double quotes, line width 110. Run `npm run lint` instead of hand-formatting.
- **Renderer never imports Pi packages.** It talks to the main process exclusively through `window.pi` (preload contextBridge). Single-source IPC channel definitions live in [packages/shared/src/ipc-channels.ts](packages/shared/src/ipc-channels.ts) and [packages/shared/src/ipc.ts](packages/shared/src/ipc.ts).
- **`packages/backend/src/pi-backend.ts` is the only file** allowed to import the Pi SDK (`@earendil-works/*`). SDK versions are pinned — do not upgrade casually.
- **Wenyou Vault & protocol security**: Never bypass `wenyou-asset://vault` GET/HEAD-only workspace allowlists and `private/`/`.wenyou/` read blocks, `packages/backend/src/wenyou/vault-paths.ts` `realpath` boundary checks, `wenyou-sandbox://app` CORS/CSP and workspace-hash IndexedDB isolation, or NTQQ VFS read-only boundaries.
- **i18n & brand cleanliness**: User-facing strings go through `useT()` and must be added to both `zh` and `en` dictionaries in `packages/desktop/src/renderer/src/i18n/`. Preserve the upstream MIT attribution to `Jaxton07/percho` while keeping user-facing brand strings clean (`brand-cleanliness.test.ts`).
- **Zustand selectors must return stable references** (module-level constants for empty values). Inline `?? []` creates a new array every render and causes infinite loops.
- **Never commit API keys, NTQQ `key_map.json`, or campaign secrets.** `models.json` uses environment variable references (`$VAR`); keys live only in your local environment.

## Architecture pointers

- **Multi-session support**: `SessionRegistry` (`packages/backend/src/session/registry.ts`) holds multiple `AgentSession` instances.
- **Wenyou domain engine**: `packages/backend/src/wenyou/` (`index.ts`, `service.ts`, `extension.ts`, `vault-paths.ts`, `docx-builder.ts`, `map-state.ts`, `ntqq-sync.ts`, `qq-ingest.ts`).
- **Permission prompts** are injected via `session.bindExtensions(...)` — adjust the `confirm` handler in `makeUiContext` rather than rewriting the whole UI context.
- **Preload bundle** must stay CJS (`format: "cjs"`, `index.cjs`) so sandboxed renderers can load it.

## Releasing

Cross-platform Siming (司命) releases are built by `.github/workflows/wenyou-release.yml` and published to [`anyu0804/siming-wenyou/releases`](https://github.com/anyu0804/siming-wenyou/releases):

- **Recommended one-command release script**:
  ```bash
  npm run release:wenyou -- --bump patch --dry-run   # preview version updates & pipeline steps
  npm run release:wenyou -- --bump patch             # sync versions -> gates -> local build+verify -> commit+push+tag -> shortcut sync
  ```
- **Manual steps (equivalent)**:
  1. Bump `version` consistently across `package.json`, `packages/shared/package.json`, `packages/backend/package.json`, `packages/desktop/package.json`, `package-lock.json`, and `packages/desktop/electron-builder.wenyou.yml`, then commit.
  2. Run `npm run check:paths && npm run repo:guard && npm run typecheck && npm run test` locally.
  3. Push a release tag matching `wenyou-vX.Y.Z` (`git tag wenyou-vX.Y.Z && git push origin wenyou-vX.Y.Z`) or trigger `Siming Release Build` via `workflow_dispatch`.
  4. To inspect or idempotently configure cloud Actions permissions and the Anti-Lockout branch ruleset on GitHub, use `node scripts/wenyou-release/configure-github-repo.mjs --dry-run` and `--apply`.

## Reporting bugs

Open an issue at [`https://github.com/anyu0804/siming-wenyou/issues/new/choose`](https://github.com/anyu0804/siming-wenyou/issues/new/choose) using the bug report template. Include your OS, app version, and reproduction steps. Never paste API keys, `auth.json`, `key_map.json`, or private campaign files into public issues.
