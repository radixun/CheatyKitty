# CheatyKitty

Use TypeScript for the main process, the preload bridge and the tests.
Keep JavaScript, HTML and CSS in the renderer. Use Objective-C for the
macOS helpers. This keeps the current Electron build and gives the helpers
direct access to ScreenCaptureKit and Vision.

Run application tests on an Apple Silicon Mac. Use synthetic input and a
separate profile. Keep screen data, credentials and local test output out
of Git.
