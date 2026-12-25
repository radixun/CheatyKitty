# Security policy

## Supported versions

The latest 1.0.x source release and the latest revision on the default branch are supported.

## Reporting a vulnerability

Use the repository's private GitHub security-advisory reporting channel when it is enabled. Do not put credentials, private assessment content, screenshots, or exploit details in a regular issue.

Include the affected revision, macOS version and architecture, impact, reproduction steps using synthetic data, and any proposed mitigation. Maintainers will acknowledge a complete report as soon as practical and coordinate disclosure after a fix is available.

## Security boundaries

Codex CLI manages its own sign-in. The app does not import cookies, ChatGPT sessions or keys from other tools.

For direct API connections, enter a key only in the API key field. The main process uses Electron safeStorage and macOS Keychain to protect the key. It saves encrypted keys and connection metadata in the private providers.json file. It does not return saved keys to the settings page. The connection name, base URL and model history are plain text. Keep credentials out of these fields. Removing a connection deletes the local entry. Revoke the key at the provider if necessary.

Opening Settings requests catalogs from saved connections. The selected provider receives test requests and question data. Use a trusted endpoint. A local server can forward data to another service. The app blocks redirects and requires HTTPS except on loopback. A provider can retain a request after local cancellation. Use synthetic data for reports and fixtures.

The current build is unsigned and not notarized. Verify a release checksum before bypassing Gatekeeper. Content protection is best effort and is not a guarantee against third-party recording.
