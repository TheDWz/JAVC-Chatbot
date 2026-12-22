# MCP servers

**Scope:** giving the model tools from MCP servers: the config, connections, sign-in, per-call approval, the files a reply can attach.
**Source:** `mcp.js` (everything protocol-related), `store.js` (config, allow-list, tokens), `main.js` and `mobile/main.js` (the host pieces), `renderer.js` (Settings → Tools and the approval dialog).

## Config

The user pastes Claude-style JSON into Settings → Tools. `parseConfig(text)` accepts `{"mcpServers": {...}}`, a bare name→entry map, or one entry, and `cleanEntry` turns each into either:

- `{type: 'stdio', command, args, env}`: a local server (desktop only), or
- `{type: 'http', url, headers}`: a remote server (desktop and phones).

Legacy SSE entries are rejected with a hint. The page sends the box's text only when it was edited: an untouched box can be empty because the saved servers are still loading or couldn't be read, and saving that would remove them. `store.saveMcp` validates the text with `parseConfig` first, so a bad paste saves nothing. The config is stored encrypted like a key (see [storage.md](storage.md)).

**Commands in the chat box.** A message starting with `/mcp` runs a command instead of being sent, in Claude Code's `claude mcp …` syntax, so a README's line works with `claude ` swapped for `/`. `Lib.mcpCommand` (`lib.js`) splits it shell-style (`Lib.words`) and reads:

- `/mcp add [options] <name> <command> [args…]` and `/mcp add [options] <name> <url>`. Options: `-t/--transport` (without it, a URL means `http`, anything else `stdio`), `-e/--env KEY=value` (local), `-H/--header "Name: value"` (remote), and `-s/--scope`, which is ignored (there is one server list). `--` ends the options; after a local server's command, every word is its args, so `npx -y pkg` needs no `--`. A remote server's options can also follow its URL.
- `/mcp add-json <name> '<json>'`, `/mcp remove <name>`, and `/mcp` or `/mcp list`, which opens Settings → Tools at its MCP section.

The page (`renderer.js` `runCommand`) sends `saveMcp({add: {name, entry}, enabled: true})` or `saveMcp({remove: name})`. The store does the edit inside its queue, from the saved servers as `parseConfig` reads them, so two quick commands can't overwrite each other: an existing name is refused (as in Claude Code), a missing one is an error, and the config is written back as `{"mcpServers": …}` with every entry in its checked form (fields the app doesn't use are dropped). The rest is the Save button's path: `cleanEntry` checks the new entry, adding turns MCP on and auto-approve off, and the other servers keep their "Always allow" tools and sign-ins. On phones `saveMcp` refuses to add a local (command) server. Commands wait while a reply is running (its tools would change under it), and an unknown `/mcp` subcommand is an error rather than a message, since a mistyped command may hold a token. The command's text never joins the chat or reaches the model. A result is a toast; an error shows in the error toast and the command stays in the box. `Lib.words` reads phone smart punctuation as meant: a curly quote opens a quote its curly or straight partner closes, and an em or en dash at the start of a word is `--`. Typing `/` opens `#cmdpop` (a listbox; the message box points at the highlighted row with `aria-activedescendant`), the commands that fit what's typed (`Lib.MCP_COMMANDS`): arrows move, Tab or a tap fills one in, Enter fills one in while what's typed is part of one and not itself a command (so `/mcp` + Enter lists), Escape closes it. Past a command's stem the rows are only reminders.

## Connections

- **JSON-RPC:** `rpc(send)` handles request ids, timeouts, cancellation notifications, and answers `ping`; other server requests get "method not found".
- **`stdioTransport`:** line-delimited JSON over the child's stdin/stdout; output is capped at 32 MB per message. A server counts as stopped half a second after it exits, even while a helper it started holds its output open. Shutdown: close stdin, wait 2 s, SIGTERM, wait 2 s for everything in the group to let go of the output (a wrapper can go before its server), SIGKILL. The child is spawned by `main.js` in its own process group (POSIX) so `child.kill` reaches what `npx` or `uvx` start. On Windows only `cmd.exe` is killed (a documented shortcut).
- **`httpTransport`:** Streamable HTTP. It sends `Mcp-Session-Id` and `MCP-Protocol-Version`, accepts JSON or event-stream answers, resumes a dropped or closed stream with `Last-Event-ID` (`readSse`; it gives up after 5 failed resumes in a row, or 30 minutes with nothing new, so a server that closes the stream every few seconds while a tool works is waited for), refreshes a token once on 401, ends the connection on 404 (session expired) so the hub starts a fresh session, and sends DELETE on close (gives up after 5 s). Its requests carry `silence` (`SILENCE`, 30 minutes): how long the host's fetch lets the server send nothing, instead of the usual 5 minutes, since a tool may work that long. Stop still ends the wait at once.
- **`connect`:** `initialize` at protocol `2025-11-25` (older revisions are accepted), then `notifications/initialized`.
- **Local servers** find `npx`, `uvx` and friends through the login shell's PATH (`shellPath` in `main.js`, read once; a shell that hangs is killed after 5 s and the app's own PATH is used).

## The hub (`makeHub({spawn, fetchFn, auth})`)

`configure`, `status` (per server: ok, error, needs sign-in, desktop-only), `reload`, `tools(signal)`, `closeAll`, `signIn`, `signOut`. Servers connect lazily and are cached by their config. A server that stops after starting is forgotten, so the next use starts it again; after `closeAll` (the app is quitting) nothing starts. A server that answers `tools/list` with "method not found" simply has no tools. Tool names are made unique as `mcp__<server>__<tool>` (at most 64 characters), `$schema` is removed from schemas, and a tool refuses to run if its server was changed or removed in Settings since the reply started. `resultText` caps tool output at 20,000 characters, and hands each file in a result to `keep` (below).

## OAuth sign-in (remote servers)

`signIn` and `discover` implement: protected-resource metadata (RFC 9728), authorization-server metadata (RFC 8414), dynamic client registration, PKCE (S256), the `resource` parameter, and `state` and issuer checks. Endpoints must be `https://` (or HTTP to this machine). Tokens are saved encrypted per server through `auth.save`; `refreshTokens` runs once at a time per server, refreshes halfway through a short-lived token, keeps the current token if the sign-in server can't be reached or answers with a redirect, 408, 429 or 5xx (only another 4xx means signing in again), and drops a refresh that finishes after sign-out.

The browser's return is host-specific and passed in as `{openUrl, listen}`:

- **Desktop:** `listen()` in `main.js` runs a one-shot HTTP server on `127.0.0.1` (random port, `/callback` only) and `shell.openExternal` opens the sign-in page (http(s) only).
- **Phones:** the redirect is `io.github.thedwz.javcchatbot:/oauth`, caught as `appUrlOpen` by `@capacitor/app` (Android intent filter in `AndroidManifest.xml`; iOS `CFBundleURLTypes` plus `SceneDelegate`). A newer sign-in replaces an older one, since every sign-in shares the address.

## Approval and the reply

`replyTools(hub, store, {approve, onDelta, signal, readFile})` reads `store.mcpForReply()` once, configures the hub, turns failures into notes in the reply, and returns the gated set. `gated(set, {allowed, approve, readFile})` returns `{defs, has, label, files, call}`; `call` parses and checks the model's arguments, then asks `approve({server, tool, args})`, which resolves to `once`, `always` or `deny`. `always` is remembered with `store.allowMcpTool`; anything else than once/always means deny (`DECLINED` is the text the model sees).

**Auto-approve** (Settings → Advanced, `mcp.autoApprove`, off by default): `replyTools`'s `approve` checks `store.mcpAutoApprove()` at each call (so switching it off counts for a reply already running) and, when it's on, answers `once` without asking, so every tool call and every attach_file path or URL runs without a dialog, and nothing is saved to the allow-list. The page only turns it on after the user types "I accept the risk." in `#riskdlg`; turning it off needs no confirmation. Saving a config with a new or changed server turns it off (`saveMcp`), since it was confirmed for the servers there were then.

The approval path to the page: `approver(sender)` in `main.js` (desktop) sends `mcp:approve` and waits for `mcp:answer`; a page that closes or crashes meanwhile denies. On phones, `approve` is the function registered with `onToolApproval`. Stop works while a dialog is open.

## Attaching files (`attach_file`)

When the reply offers MCP tools, it also offers `attach_file`. A tool result's files become ids `f1`, `f2`…; a `path` (absolute, on the user's computer) or `url` (http(s), or a `file:` URL on the desktop) attaches a file the tool saved. Attached files collect in `files` and come back with the reply (`api.js` `chatStream`), saved into the chat by `chats.js` (`keepFiles`).

- **From a result:** `resultText(res, keep)` hands every file in a tool result to `keep`: image and audio blocks, resource blobs, and text resources whose `mimeType` isn't `text/plain`. `keep` returns a hint line that stands in for the file: `[file "name" (mime, size): attach_file {"id": "fN"} attaches it to your reply]`. The hints are appended after the text, so the 20,000-character cut never drops them. A `resource_link` says `attach_file {"url": …}` attaches it. Without `keep` (no `attach_file`) media blocks are still `[image omitted]`-style notes, as before.
- **By path or URL:** the model is asked first, through the normal tool dialog with `server` shown as "The model" and `app: true` — every path and URL is asked, each time; the dialog hides "Always allow" for `app` calls, and `replyTools` never saves one for them (it skips `allowMcpTool` for `app`). Then `readFile(ref, signal)`, passed in by the host, reads it. When the approved URL redirects to another origin, `fetchFile` throws with `movedTo` and `attach` asks again for `{url, redirectedFrom}`; the file keeps the name in the first address. A file over 50 MB is refused; files in a result over 50 MB get a note to save the file and attach it by path.
- **Limits:** 50 MB per file (`FILE_MAX`; 10 MB on phones, which pass `maxFile`), 20 files per reply (`FILES_MAX`, checked before anything is asked or downloaded), the same file twice counts once (matched by its data), and a second file with the same name gets `-2`, `-3`… before the extension. The set still returns text to the model: `tools()`'s `run` and `gated`'s `call` resolve to a string.

`readFile` per host:

- **Desktop** (`main.js`): an absolute path or `file:` URL — a regular file, at most 50 MB — or an http(s) URL fetched by `Mcp.fetchFile` (streamed, cut off past 50 MB).
- **Phones** (`mobile/main.js`): URLs only; a path errors ("files on a computer can only be attached in the desktop app").

## Creating files (`create_file`, `make.js`)

When Settings → Tools → **Let models create files** is on and the model takes tools (`toolsOk()`), the page sends `opts.files` and the host calls `replyTools` with `make` (`make.js` `makeFile`), with or without MCP: with MCP off, `replyTools` skips the hub and uses an empty tool set, and when MCP's config can't be read the reply still gets `create_file`. `gated` adds `Make.CREATE_DEF`, labelled "Create file".

- **The tool:** `{name, format, content?, sheets?, title?, subtitle?, slides?}`. `format` is `xlsx`, `pdf`, `md`, `txt`, `pptx` or `csv` (`ppt` counts as `pptx`). md, txt and csv take `content`; pdf takes Markdown `content`; xlsx (and csv) take `sheets: [{name, rows}]` (cells are strings, numbers, booleans or null; the first row is the bold header; a string starting with `=` is a formula); pptx takes `slides: [{title, bullets, notes}]` and an optional title slide. Every field is checked (`makeFile` throws a message for the model), up to 200,000 cells.
- **Making it:** xlsx is SpreadsheetML written by hand and zipped with JSZip (`fullCalcOnLoad`, since formulas have no saved result). `formulaOf` decides whether a `=` cell is a formula or text such as `=== Totals ===` (Excel calls a file with a formula it can't read damaged), gives functions newer than the format their `_xlfn.` prefix (`NEWER`; the page's preview hides it), and follows sheets that had to be renamed. A cell over Excel's 32,767 characters is an error for the model. pdf is pdfmake (Roboto: Latin, Greek and Cyrillic) from `marked.lexer` tokens, with entities decoded and HTML reduced to its text; `pdfTable` keeps wide tables on the page (smaller letters, then words cut into lines). pptx is pptxgenjs (16:9); bullets that don't fit get smaller letters, then further slides titled "… (2)" (`bulletPages`, an estimate). Control characters are left out of all of them; csv gets a UTF-8 BOM. The result is `{name, mime, data, size, made: true, source}`: `source` is a text form of what the model wrote (sheets as CSV, slides as an outline), at most 20,000 characters, which `Lib.requestMessages` can send back with later turns (see [chat-turn.md](chat-turn.md)).
- **Libraries:** `makeFile(args, load)` gets them from `load()` and has no top-level require of them, so the phone bundle stays small. Desktop: `main.js` `loadMake` requires them on the first file and sets pdfmake's URL policy to fetch nothing and its local policy to its own font folder. Phones: `mobile/main.js` imports `www/vendor/make-libs.js`, built from `mobile/make-libs.mjs` (the browser builds, with pdfmake's fonts as a virtual file system).
- **Approval:** the file is made first (so a bad call never reaches the user), then asked through the tool dialog as "The model" with `create: true`: the dialog title is "Create this file?", it shows the name and the start of the arguments, and offers Always allow. "Always allow" saves `files.ask = false` (`store.allowCreate`), so later files run unasked; the **Ask before creating a file** switch turns it back on. Auto-approve (Settings → Advanced) covers it too. Then it goes through the same `add` as `attach_file`: 20 files per reply (checked before making), 50 MB, dedupe (a created file and an attached one with the same bytes stay two files, since they're stored apart) and `-2` names. A reply stopped while the file was being made asks nothing (`ask`, used for every approval).
- **A model that rejects tools:** with `create_file` the only tool, every chat now carries tools. See [chat-turn.md](chat-turn.md) for the fallback.

## Limits you will hit

- No local (command) servers on phones; they report "desktop-only".
- Tool calls and results are not saved with the chat (see [chat-turn.md](chat-turn.md)); files the model attaches to its reply are.
- Up to 20 tool rounds per reply.
- The stdio transport caps a message at 32 MB (`OUT_MAX`), so a stdio server can't return more than about 24 MB of base64 inline in one result. HTTP servers can stream, but `resultText` still cuts tool output at 20,000 characters (files are attached whole, outside that text).
