# Changelog

CheatyKitty follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

- Add direct connections for OpenCode Go, Chat Completions, Responses, Anthropic Messages and Google Gemini.
- Search models across accounts. Show the provider and input type on the panel. Keep direct API keys encrypted on this Mac.
- Separate model selection, connections and capture controls. Explain a failed request above the previous answer.

## [1.0.1] - Unreleased

- Keep the display and model fixed for each request. Stop all local steps on cancellation.
- Add Start Auto and Pause Auto. Wait for a new start after an error, a screen lock or a display change.
- Add Send only OCR text. Keep images out of Spark requests and text requests.
- Check the response fields and model metadata. Preserve symbols, decimal values and option labels. Show a warning for conflicts with OCR.
- Keep the error visible with the previous result. Let users scroll through long answers.
- Use separate test profiles, synthetic failure cases and checks for the exact capture and package contents.

- Clip animated progress to its own column while a previous answer remains visible.
- Render overlay opacity on a transparent surface, avoiding native window-opacity artifacts.
- Load model and reasoning suggestions from Codex CLI; allow manual IDs and new effort levels.
- Add an independent FAST switch and pass the selected configuration to both answer and connection-test requests.
- Route catalog-discovered text-only models through local OCR.

## [1.0.0] - 2026-10-01

First source release for Apple Silicon Macs running macOS 14 or newer.

- Desktop overlay with Question + Answer and Answer-only layouts, configurable opacity, and click-through outside its controls.
- Manual global shortcut and non-overlapping Auto capture at intervals of 3–15 seconds.
- Native ScreenCaptureKit capture and local Apple Vision OCR.
- Exact Codex CLI model selection with medium reasoning, diagnostic checks, and no silent model fallback.
- Temporary capture data, bounded process diagnostics, and authentication owned by Codex CLI.
- Reproducible macOS builds, automated tests, repository hygiene, packaging verification tools, and synthetic documentation media.

This release distributes source code only. Locally built installers are unsigned and not notarized. Real capture permissions, authenticated model answers, global shortcuts, multi-display behavior, VoiceOver, Gatekeeper, and packaged-app acceptance require separate manual validation.
