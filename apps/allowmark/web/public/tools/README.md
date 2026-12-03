# Allowmark local usage exporters

The passive exporters never sign in to a provider, make network requests, read credential stores, or install CLI settings. The separate, opt-in `claude-sync.mjs` companion can invoke the unmodified official CLI login, install its own local capture hook and send sanitized usage to your chosen Allowmark HTTPS origin. It never reads provider credentials. For local file export, download all four `.mjs` files into the same directory and inspect them before running: `claude-statusline.mjs`, `codex-status-copy.mjs`, `codex-status-parser.mjs` and `statusline-file.mjs`. For Claude automatic sync, also download `claude-sync.mjs`. Node.js 22 or later and macOS/Linux are required. Source is from the Allowmark/QuotaDock project, under its MIT license.

Install Node.js from [nodejs.org](https://nodejs.org/en/download), then check `node --version` is 22 or later. No repository clone or npm install is needed for these four downloaded files. Alternatively, the website's **Paste Codex status** flow requires no Node installation: it uses the same `codex-status-parser.mjs` inside your browser, clears the pasted input and shows a sanitized preview. The page does not read your clipboard automatically or send the raw status to the server; only an explicit save sends allowed usage fields. Do not paste credentials, cookies or diagnostics.

## Codex: official Whole status copy

This importer supports the official Codex **Whole status PlainText** formats from **0.169.0 and 0.172.0 only**. Their copy/header/provider/account/quota/reset renderers were compared in the official tagged source; this is not a real authenticated CLI capture or provider-account verification. No intermediate or future versions are implied. Run `/status`, then `/copy` and choose **Whole status** locally. Use the browser-local paste flow or the local-file export below. Never send raw clipboard text to the server: it can contain identity and local paths. Wrapped screenshots, partial TUI text and other versions are not supported; an unsupported version returns `unsupported_version` rather than guessing.

Source references: [0.169 Whole status copy](https://github.com/openai/codex/blob/d32063f96c2dff1dc96af839b3952abb6acfeda4/codex-rs/tui/src/chatwidget/copy_picker.rs#L22-L35), [0.172 Whole status copy](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/tui/src/chatwidget/copy_picker.rs#L22-L35), [0.172 status rendering](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/tui/src/status/card.rs). A failed refresh may still show cached quota without an error marker; the exporter cannot attest freshness.

From the directory where you saved the four tools, on macOS:

```sh
mkdir -m 700 "$HOME/allowmark-export"
pbpaste | node ./codex-status-copy.mjs --output-file "$HOME/allowmark-export/codex.json"
```

On Linux with an already installed Wayland clipboard tool:

```sh
wl-paste --no-newline | node ./codex-status-copy.mjs --output-file "$HOME/allowmark-export/codex.json"
```

Or, with an already installed X11 clipboard tool:

```sh
xclip -o -selection clipboard | node ./codex-status-copy.mjs --output-file "$HOME/allowmark-export/codex.json"
```

Create the same private output directory first. Output is a private 0600 file under a private 0700 directory. Select **codex.json**, not the original status text, in Allowmark's Import usage panel. No browser upload occurs until you review and explicitly save the sanitized preview. Account attribution remains unverified. The copied receipt is not a provider observation or automatic refresh. Reset text has no verified year/timezone and is preserved, not converted.

## Claude Code: passive official statusline input

The tool accepts the official statusline JSON on stdin and allowlists only five-hour/seven-day usage and reset values. It does not install or change a statusline setting. Read the [official statusline configuration instructions](https://code.claude.com/docs/en/statusline) and the [public parser contract and limitations](https://github.com/quotadock-dev/quotadock/blob/main/bridge/claude-statusline.md).

Create a private output directory:

```sh
mkdir -m 700 "$HOME/allowmark-export"
```

If you already have an owner-approved statusline hook, preserve it and explicitly arrange for its stdin to also reach:

```sh
node /absolute/path/to/claude-statusline.mjs --output-file /absolute/private/directory/claude.json
```

The directory must be owned by you, non-symlink and 0700; the output must be absent or a private regular file. With `--output-file`, the tool prints `Allowmark · Claude Code export received` to stdout, so this message becomes the visible Claude Code statusline when used as the sole hook. Keep an existing hook's behavior and do not configure it blindly. If no numeric rate-limit values are provided, Allowmark cannot create a gauge from them. Choose the sanitized **claude.json**, review, and explicitly save. This is experimental Claude Code subscription-scope data, not API usage, verified account identity, or total Claude usage.

For a new hook only, after reviewing the script, you can manually merge the following `statusLine` property into your own `~/.claude/settings.json`. Replace both absolute paths with your actual paths. Do not replace the entire settings file or overwrite an existing statusLine property. The command runs locally when Claude Code supplies statusline input; the website does not change the setting for you.

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /absolute/path/to/claude-statusline.mjs --output-file /absolute/private/directory/claude.json"
  }
}
```

Use your already authenticated Claude Code normally. Eligible rate-limit fields may appear only after its first response. If `claude.json` has at least one numeric quota window, select that file in Allowmark. No gauge is possible when your CLI supplies no numeric limits. To stop future exports, remove only the hook you added; deleting the website report does not remove your local hook or file.

## Claude Code: opt-in official CLI companion

This is not a Claude.ai OAuth client, a provider-issued quota API, or an official Anthropic integration. Authentication stays inside the installed, unmodified Claude Code binary. The companion captures only the [documented statusline data](https://code.claude.com/docs/en/statusline), not credential files, Keychain entries, conversations, session IDs, account email or working directories. It cannot verify your provider account, plan or cross-device freshness. Eligible subscription limits may be missing until the first model response, and either window may be absent independently. Do not run a paid model request merely to test this setup.

The server feature is **closed by default**. Operators must publish matching automatic-upload disclosures and an effective terms version, configure legal readiness and explicitly enable `QUOTADOCK_CLAUDE_CLI_READY=1` before issuing connections. Do not enable it just to bypass unavailable signup or legal readiness. Existing manual import remains available independently.

1. Download and inspect `claude-sync.mjs`, `claude-statusline.mjs` and `statusline-file.mjs` into one stable directory. Install Claude Code using [Anthropic's official instructions](https://code.claude.com/docs/en/setup) if needed. The companion does not download or replace Claude Code.
2. If not already signed in, run `node ./claude-sync.mjs login`. This invokes only `claude auth login` with the official binary's terminal/browser flow. Complete it locally; never paste provider credentials or provider OAuth codes into Allowmark.
3. Sign in to Allowmark's consumer `/app`, open **Connect Claude Code**, confirm your password/MFA when requested, enter a device label and explicitly consent to automatic sanitized uploads. The one-time pairing code expires after five minutes. It is an **Allowmark** permission, not a provider credential. Keep it out of URLs, shell arguments, history, screenshots and logs.
4. Run the following with your actual server origin. The code is requested on stdin, not as an argument. Do not use HTTP or disable TLS verification.

```sh
node ./claude-sync.mjs connect --server https://YOUR-ALLOWMARK-HOST --directory "$HOME/allowmark-claude"
```

The capability permits only sanitized Claude usage upload and self-revocation, expires after 30 days and is stored in `connection.json` mode 0600 under your owned, nonsymlink directory mode 0700. Server storage holds only a domain-separated capability hash. A new connection clears the companion's previous cached reading; it never silently reassigns that reading to a new Allowmark account. If connecting fails after the server consumed the code, revoke the pending/connected entry in the website and issue another; do not assume a failed response means the code is reusable.

5. Explicitly install the capture-only hook:

```sh
node ./claude-sync.mjs install --directory "$HOME/allowmark-claude"
```

This merges only `statusLine` in `~/.claude/settings.json`, preserving other settings. An existing different statusline is **never overwritten**, including on uninstall. Existing settings must be an owned private regular file, and `~/.claude` must be private and nonsymlink. If you already have a hook, leave it in place and explicitly arrange for the same stdin to also reach `node /absolute/path/claude-sync.mjs capture --directory /absolute/private/directory`. Do not pipe the hook's display text as JSON. The capture command performs no network requests and writes only allowlisted `usage.json`; its output becomes the visible statusline when used alone. Move neither the tools nor their private directory after installation without uninstalling/reinstalling your own hook.

Close Claude Code and any settings editor before installing or uninstalling. Settings are read and atomically replaced, not merged against concurrent edits; changes made by another writer during that operation can be lost. Keep a private backup of your settings and do not edit them concurrently.

6. Use Claude Code normally. In another terminal, run:

```sh
node ./claude-sync.mjs sync --directory "$HOME/allowmark-claude"
```

Leave this process running to check the local outbox every 30 seconds. Ctrl+C stops uploads; no background startup service is silently installed. Use `--once` for an explicit one-shot sync. The website refreshes stored reports while visible; this does not query Anthropic. Identical quota/reset values retain the original local receipt and are not repeatedly uploaded. Missing numeric limits mean **nothing uploaded**, not zero/unlimited or a successful live quota check. Zero remains zero; a past reset never refills it. The original local receipt and server import time remain separate. An unchanged reading can become stale even while the daemon runs.

`node ./claude-sync.mjs status --directory "$HOME/allowmark-claude"` shows only local expiry and the last confirmed upload, not an authenticated provider identity or fresh server connection check. Network failures preserve the unsent reading and do not record a successful upload. Authentication/authorization rejection stops sync; use the website to inspect consent, expiry or revocation. Do not share `connection.json` or the private directory. One Claude report per Allowmark user is supported; another device/manual import replaces that provider's previous report.

If a committed upload loses its acknowledgement, a retry can be rejected as an old receipt (409). The daemon keeps watching for later changed readings but does not count that rejection as a confirmed upload or refresh the original timestamps. A one-shot `--once` invocation still exits unsuccessfully for an unconfirmed or superseded reading. Transport errors while reading the response are also unconfirmed, not successful syncs.

To stop and revoke uploads, stop sync, then run:

```sh
node ./claude-sync.mjs disconnect --directory "$HOME/allowmark-claude"
node ./claude-sync.mjs uninstall --directory "$HOME/allowmark-claude"
```

Disconnect confirms revocation (or already-invalid credentials) before removing the local capability. On uncertain network failure it retains the capability and reports failure: revoke in the website rather than assuming success. Uninstall removes only this exact hook; it does not delete website reports, your cached file or other Claude settings. Website connection revocation stops uploads; report deletion also invalidates associated Claude upload permissions so a running tool cannot recreate a deleted report. Remove your remaining sanitized local cache explicitly if you no longer need it. Account recovery, MFA/security revocation, suspension or terms changes can invalidate a connection; reconnect with fresh explicit consent rather than copying old tokens.

## Privacy and meaning

- File import accepts only sanitized JSON contracts. The Codex paste form sanitizes supported Whole status in browser memory before preview. Neither flow accepts credentials, raw logs or diagnostics as report formats.
- Reports are manually supplied or explicitly uploaded by the local companion, not provider-attested. Never call these values LIVE.
- Zero is a measured zero; unknown is not zero or unlimited. Windows are independent and never summed. A past reset does not refill a gauge.
- The server records its own import time separately and keeps the original local receipt unchanged. The page does not itself recollect from the CLI; optional companion uploads require a locally running capture hook and sync process.
- The current candidate supports one report per provider per Allowmark user. A second import for the same provider replaces the previous report; multiple independently verified provider accounts are not implemented here.

## License

MIT License

Copyright (c) 2026 QuotaDock contributors

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
