<p align="center">
  <img src="assets/cheatykitty-icon.png" width="112" alt="CheatyKitty icon" />
</p>

<h1 align="center">CheatyKitty</h1>

<p align="center">
  <strong>A macOS overlay for Codex CLI, OpenCode Go and other model providers.</strong>
  <br />
  Read visible test questions, ask your selected model, and see a concise suggested answer without switching apps.
</p>

<p align="center">
  <img alt="macOS 14+" src="https://img.shields.io/badge/macOS-14%2B-111111?logo=apple" />
  <img alt="Apple Silicon" src="https://img.shields.io/badge/Apple%20Silicon-arm64-111111" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white" />
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-8BFF2C" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-it-does">What it does</a> ·
  <a href="#modes-and-models">Modes & models</a> ·
  <a href="#configuration">Configuration</a>
</p>

<p align="center">
  <img src="docs/media/synthetic-demo.gif" width="960" alt="Synthetic CheatyKitty demo: ready, capture, analysis, and B — 4 result" />
</p>

> [!NOTE]
> CheatyKitty is a discreet overlay, not a guarantee of invisibility. Use it only where assistance is permitted; it does not evade third-party capture or proctoring.

> [!IMPORTANT]
> Version 1.0.1 is in development. The first public source release is 1.0.0. Local builds are unsigned and have no notarization. This repository has no official installer.

## What it does

CheatyKitty helps find answers to test questions already visible on your screen:

1. **Trigger** — Press the global shortcut or select **Start Auto** on the panel.
2. **Capture** — Capture the visible test question from the screen.
3. **Recognize** — Read the question and visible choices with image understanding and local Apple Vision OCR where needed.
4. **Select** — Send the question to the selected provider and model.
5. **Present** — Show the recognized question and concise selection, such as `B — 4`, without switching apps.

Auto mode can repeat this answer flow hands-free after the previous run finishes. CheatyKitty suggests an answer; it **does not click, fill, or submit controls in other apps**.

## Product tour

### The answer stays in view

<p align="center">
  <img src="docs/media/main-result.png" width="960" alt="CheatyKitty main overlay showing a synthetic question and the selected answer B — 4" />
</p>

The compact overlay supports a two-column **Question + Answer** view and a full-width **Answer only** view. It can stay above normal windows and across Spaces while remaining click-through outside the brand drag area and the Settings/Quit controls.

### Settings

- **Models** lists the models from your connections. Search by model or provider. Select a row or type an ID.
- **Connections** lets you add and test API connections and inspect Codex CLI.
- **Capture** controls the shortcut, interval, capture area, layout and panel opacity.

<p align="center">
  <img src="docs/media/settings.png" alt="The Models tab with a sample Codex CLI connection" />
</p>

## Modes and models

### Manual and Auto

- **Manual** — Press the global shortcut. The app uses the display under the pointer at that time. For a smaller capture, select **Select area** in Settings. Press the shortcut again to cancel.
- **Auto** — Save Auto mode and close Settings. Move the panel to the correct display and select **Start Auto**. The app keeps that display for the session. It waits 3–15 seconds before the first capture and after each result. Select **Pause Auto** to stop. To change the display, pause, move the panel and start again.

Only one mode can run at a time. Auto starts paused each time you open the app. Settings temporarily pauses an active session. An error, screen lock, sleep, loss of the display or a change to the model or input requires a new start. Changing the model or input clears the previous result. If you cancel after a request starts, the service may already have the request.

**Check answer** means the app could not confirm the choice against local text. Check the original question. With text input, the app rejects a conflicting choice after one repair attempt. Scroll the results to see a long answer. For keyboard access, focus the results and use the arrow keys or End.

### Select a model

Open **Settings → Models**. Select **Refresh** to update the catalogs. You can connect several accounts for the same service. Each connection has its own name and last selected model. For a service without a catalog, select its name and type the exact model ID.

Select **Test model** to send a short text request. This test can use your allowance. An `OK` reply confirms text access at the time of the test. Image input needs a separate check. Select **Save settings** to apply your choice. The app does not switch to a different provider if a request fails. An API can resolve a model alias to a different version.

**Codex CLI** uses [model/list](https://developers.openai.com/codex/app-server#list-models-modellist) for suggestions. Its defaults are `gpt-5.6-luna`, `medium` and FAST off. You can enter a reasoning level. **FAST** requests `service_tier="fast"`. Availability and cost depend on the account and model. The CLI test checks the reported model and effort. It cannot confirm the applied service tier. These controls apply only to Codex CLI.

### Control image input

Select **Send only OCR text** and save settings to keep screenshots on this Mac for all connections. The provider receives the recognized text. If local OCR fails in this mode, the app stops before it sends the question. Spark and known text models always use text.

With this setting off, image models can receive the screenshot and OCR text. For an unknown model, Codex CLI can receive an image. Direct API connections use only OCR text unless you select **Allow for unknown models**. Select **OCR text only** in the connection to prohibit images for that provider. Check the display for private data before capture. The app removes the temporary PNG before a text request and removes its work folder when the request ends. A question can use a second request if the first answer fails validation.

## Quick start

### Requirements

- Apple Silicon (`arm64`) Mac
- macOS 14 Sonoma or newer
- Node.js 22.12 or newer and npm
- Xcode Command Line Tools for the native macOS helpers
- A configured API connection or Codex CLI with ChatGPT sign-in
- Screen Recording permission for CheatyKitty

Intel Macs and Windows/Linux are not supported.

### Run from source

```bash
npm ci
npm start
```

### Verify a change

```bash
npm run check
```

The check runs TypeScript validation (including unused code checks), automated tests, repository hygiene, a clean application build, icon fidelity checks, and a source smoke test. Authenticated model calls, Screen Recording permission, global shortcuts, multi-display behavior, VoiceOver, Gatekeeper, and packaged-app behavior remain manual release gates.

Run application checks locally on a supported Mac. Hosted CI runs TypeScript and repository hygiene checks only; it does not launch or test the application.

`npm run clean` removes generated build, coverage, visual-check, and release output. Dependencies remain available for development. Keep agent scratch files in the ignored `.agent-work/` directory; do not make application code or build tools depend on them. Repository hygiene supports both a normal checkout and a Git worktree.

During source development, macOS grants Screen Recording permission to Electron rather than to the packaged CheatyKitty bundle.

### Build an unsigned installer

The source release includes no prebuilt DMG. To create an unsigned Apple Silicon installer locally:

```bash
npm run dist:mac
```

The installer is written to `release/CheatyKitty-1.0.1-arm64.dmg`. Generated installers belong outside source history.

### Install an internal unsigned build

If you receive an independently reviewed internal DMG through an authorized channel:

1. Verify its separately supplied SHA-256 checksum.
2. Open the DMG and drag `CheatyKitty.app` to Applications.
3. In Finder, Control-click CheatyKitty and choose **Open**. If needed, use **System Settings → Privacy & Security → Open Anyway** only after verifying the source and checksum.
4. Allow CheatyKitty in **System Settings → Privacy & Security → Screen & System Audio Recording**, then quit and reopen it.

The current build is unsigned and not notarized. Do not treat it as publisher-verified.

## Configuration

### Connect OpenCode Go

1. Get a personal API key for a workspace with an active [OpenCode Go subscription](https://opencode.ai/docs/console/go/).
2. Select **Settings → Connections → Add provider → OpenCode Go**. Enter the key and select **Save connection**.
3. On **Models**, choose a model, check the input type and select **Test model**.
4. Select **Save settings**. Check the provider and input type on the panel.

The app uses the [Go catalog](https://opencode.ai/docs/console/api/models/) and the Go Chat Completions endpoint directly. You do not need OpenCode CLI. Go is designed for coding agents. Access from this app depends on the workspace and the service rules. A model in the public catalog does not prove access.

### Connect another API

Select **Add provider**. Choose the API format. Enter a unique name, a trusted API base URL with its version, the authentication method and the API key if required. Use HTTPS. HTTP is available only on the local computer. Omit the final request path, query parameters and credentials from the URL.

| Format | Example base URL | Path for answers |
| --- | --- | --- |
| OpenAI Chat Completions or compatible | `https://api.openai.com/v1` | `/chat/completions` |
| OpenAI Responses | `https://api.openai.com/v1` | `/responses` |
| Anthropic Messages | `https://api.anthropic.com/v1` | `/messages` |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `/models/{id}:generateContent` |
| Local Chat Completions server | `http://127.0.0.1:8000/v1` | `/chat/completions` |

Authentication options include Bearer, `x-api-key`, `x-goog-api-key`, `api-key` and no authentication. Other protocols or sign-in methods need a compatible gateway. Each server must return a complete text answer. The model must follow the requested JSON format.

**Save connection** stores the connection immediately. Editing the active connection pauses Auto and changes the destination for the saved model. To try a new destination first, create a separate connection. To remove an active connection, select and save a different provider first.

### Connect Codex

1. Install Codex CLI, or an application bundle that includes it.
2. Run `codex login` in Terminal and finish ChatGPT sign-in.
3. Open **Settings → Connections → Codex CLI settings and diagnostics**. Select **Auto-detect**.
4. If discovery cannot find Codex, choose the executable explicitly or configure `CODEX_PATH`.
5. On **Models**, select Codex CLI and a model. Select **Test model**, then **Save settings**.

Discovery checks a saved executable override, `CODEX_PATH`, `PATH`, common package-manager locations, and bundled Codex locations in installed Codex/ChatGPT apps. A wrong or missing saved override fails clearly.

Codex CLI manages ChatGPT sign-in. Direct API connections store encrypted keys separately. See [Security boundaries](SECURITY.md#security-boundaries).

## Project structure

- `src/` — Electron main process, preload bridge, renderer, settings, parser, and scheduling logic.
- `native/` — minimal ScreenCaptureKit and Vision OCR helpers for arm64 macOS.
- `tests/` — deterministic unit and contract tests with synthetic data.
- `scripts/` — build, visual, packaging, privacy, parity, and release verification tools.
- `assets/` — the canonical CheatyKitty icon source.
- `docs/media/` — reviewed synthetic screenshots used by this README.

## Contributing, security, and license

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). CheatyKitty is licensed under the [MIT License](LICENSE). Electron/Chromium and development-tool notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
