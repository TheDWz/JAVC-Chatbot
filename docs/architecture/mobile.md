# Mobile: Android and iOS

**Scope:** the Capacitor shell, how the page is bundled for phones, the adapters in `mobile/native.js`, and the two native plugins.
**Source:** `mobile/main.js`, `mobile/native.js`, `mobile/build.mjs`, `capacitor.config.json`, `android/` (`JavcPlugin.java`, `MainActivity.java`, `AndroidManifest.xml`), `ios/App/App/` (`JavcPlugin.swift`, `MainViewController.swift`, `SceneDelegate.swift`, `Info.plist`). Build and CI are in [build-ci.md](build-ci.md).

## Shape

Both phone apps are a Capacitor 8 shell (`appId` `io.github.thedwz.javcchatbot`, `webDir: www`, no `server` block) around the same page as the desktop. Only `window.api` differs: `mobile/main.js` builds it inside the page from the shared core plus a native plugin called `Javc`. There is no Node, so everything the core needs from the host arrives through the plugin (see [window-api.md](window-api.md)).

## The bundle (`mobile/build.mjs`)

Recreates `www/` (not committed): bundles `mobile/main.js` to `www/mobile.js` with esbuild (IIFE, target `chrome123` and `safari17.5`); copies `renderer.js` and `lib.js` unchanged; copies `marked.umd.js`, `jszip.min.js` (loaded by the file dialog's xlsx and pptx previews), `pdf-parse.es.js` and `pdf.worker.mjs` into `www/vendor/`; bundles `mobile/make-libs.mjs` to `www/vendor/make-libs.js` (ESM, minified: pdfmake's browser build with its fonts, pptxgenjs, JSZip and marked, about 2 MB, for `create_file`); and rewrites `index.html` with three exact-match `swap()` calls (the sandbox `frame-src`, the marked script path, and a `mobile.js` script tag before `renderer.js`). **`swap()` throws if its target text is missing**, so editing those lines of `index.html` breaks the build on purpose. `--selftest` also bundles `mobile/smoke/ios-selftest.mjs`; release builds never include it. `cap sync` then copies `www/` into the native projects.

## Adapters (`mobile/native.js`)

The plugin is passed in, so `test.js` runs all of this with a fake.

- **`makeNativeFetch(plugin)`** gives `api.js`, `anthropic.js` and `mcp.js` a `fetch`: `httpStart` resolves with `{status, headers}`, then the body arrives as `http` events (`data` as base64, `end`, `error`) feeding a `ReadableStream` inside a real `Response`. The plugins hand a redirect back instead of following it; `mobile/main.js` wraps this fetch in `net.js`'s `followed`, as the desktop does with Node's. Request headers are flattened to a plain object first, since a `Headers` instance (what the Anthropic SDK sends) would cross the bridge as `{}`. Aborts call `httpAbort`. No CORS applies, and `http://` works for local servers. Statuses 204, 205 and 304 get no body.
- **`makeNativeDisk(plugin, dir)`** maps `io` to `fsRead`, `fsWrite`, `fsRemove`, `fsList`, `fsRename`, and rejects names with a slash, `.` or `..`.
- **`makeNativeCrypto(plugin)`** maps `crypto` to `cryptoAvailable`, `encrypt`, `decrypt`. `available()` does one real round trip and caches it; if it fails, `store.js` keeps keys as `keyPlain` in the private file.

## `mobile/main.js`

Builds `window.api` (same names as `preload.js`), plus: PDF extraction in the page with `pdf-parse`'s browser build, loaded on first use; `libs`, the `www/vendor` paths of the libraries the file dialog's previews load; `create_file` with `make-libs.js`, also loaded on first use (see [mcp.md](mcp.md)), a 10 MB limit on each attached file (`PHONE_FILE_MAX`: files cross the bridge as text, and a phone gives the app about 200 MB) and 22 MB on an export (`PHONE_EXPORT_MAX`; 16 MB of it files, the rest is left out and counted), sent as base64, both also for iOS; and `expireMade` (hourly and on settings changes); `copyText` through the plugin; the OAuth redirect (`io.github.thedwz.javcchatbot:/oauth`, received as `appUrlOpen`); MCP with `fetchFn: nativeFetch` and no `spawn`, and `attach_file` reading http(s) URLs only (`Mcp.fetchFile` through `nativeFetch`); `readAttachment`/`saveAttachment` over the chat store and the plugin's `saveFile` (`base64: true`); and the Back button (`closeTopLayer()` closes the top dialog, otherwise the app is minimized).

## The plugin contract

Both plugins implement the same 16 methods with the same arguments and results: `httpStart`, `httpAbort`, `keepAlive`, `fsRead`, `fsWrite`, `fsRemove`, `fsList`, `fsRename`, `cryptoAvailable`, `encrypt`, `decrypt`, `sandboxCreate`, `sandboxFile`, `copyText`, `openUrl`, `saveFile`. `saveFile({name, mime, data, base64})` shows the system's save screen and resolves `{saved}` (false if cancelled): with `base64: true` it writes `data` as bytes (attached files and chat exports), otherwise as text. `keepAlive({on})` says whether a reply is running, so it goes on when the user leaves the app; `mobile/main.js` sends it around every `chat` (off comes 3 s late, for the reply after a summary and for saving the chat). Android uses `ACTION_CREATE_DOCUMENT` and writes off the main thread; iOS writes a temporary file (complete file protection), presents `UIDocumentPickerViewController(forExporting:asCopy:)` and removes the file when the screen closes. `sandboxFile({key, mime, data})` holds one of a reply's files for its rich pages and answers `{held, url}`; without `data` it only says whether it still holds the key, so a page never sends the same file twice (see [rich-replies.md](rich-replies.md)). Keep them in step when one changes. Ciphertext is `base64(nonce | ciphertext | tag)` with AES-256-GCM on both.

## Android (`android/app/src/main/java/io/github/thedwz/javcchatbot/`)

- **`JavcPlugin.java`:** HTTP through `HttpURLConnection` on a thread pool (http and https only; 30 s connect, 300 s read unless the request's `silence` says otherwise; events posted on the main thread to keep order). A redirect is handed back as the answer. `saveFile` resolves `{saved: true}` only after the stream has closed, since some providers write the file on close. Files under `getFilesDir()` with path canonicalization; writes go temp file, fsync, rename. Keys: an AES-256-GCM key (alias `javc-api-keys`) in the Android Keystore, never exported; the layout is `base64(12-byte IV | ciphertext+tag)`. Sandbox pages and their reply files: see [rich-replies.md](rich-replies.md). `copyText` uses `ClipboardManager`; `openUrl` allows http(s) only.
  - **The key is only made when nothing needs the old one.** The Keystore reports a key as missing both when it's gone and when it fails for a moment. So decrypting never makes a key, and encrypting makes one only while `settings.json` and `chatkey.json` hold no `keyEnc`. Otherwise it's an error, and the app says the keystore isn't working until it answers again or the keys are entered again.
  - **`saveFile` keeps the data out of the call** while the save screen is open, since Capacitor puts an open call in the activity's saved state, where over about 100 KB crashes the app. If Android closes the app behind the save screen, a system toast says the file wasn't saved. A picked existing file is emptied first (`wt`, or `w` and a truncate where a provider such as Drive refuses that).
  - **When the activity is destroyed,** its requests are stopped, since the page that wanted them is gone.
- **`ReplyService.java`:** the foreground service (`dataSync`) behind `keepAlive`, with a "Reply in progress" notification (Android shows it after about 10 s) and a wake lock. Without it Android freezes the app soon after the user leaves it, and the reply is lost. It is started with `startService`, which works because Send is tapped in the app. The first reply asks for the notification permission (Android 13+), once; replies run on without it. Android 15 allows 6 hours a day.
- **`MainActivity.java`:** refuses to start unless the web view supports `WEB_MESSAGE_LISTENER` and is version 123 or newer (the page needs CSS `light-dark()` and `field-sizing`), and shows an update dialog instead. Without that feature Capacitor's bridge would be reachable from every frame, including sandboxed model HTML. It also intercepts the sandbox host, and its Chrome client denies every permission request and geolocation. After Capacitor loads, it removes the cookie plugin's JavaScript interface, which every frame could call (model-written pages too), and its `CookieHandler`, which added the web view's cookies to the app's own requests.
- **Manifest and Gradle:** `allowBackup=false`, cleartext allowed (for local servers), `singleTask`, the OAuth intent filter, `configChanges` for everything a user can change while a reply runs (rotation, font size, bold text, language and its direction), since a rebuilt activity loses the page; minSdk 26, compile and target SDK 36. `app/build.gradle` reads the version from `package.json` (see [build-ci.md](build-ci.md)); release signing comes from environment variables, falling back to the debug key when there is no keystore.

## iOS (`ios/App/App/`)

- **`JavcPlugin.swift`:** HTTP through one ephemeral `URLSession` (no cache or cookies; a redirect is handed back, not followed; 300 s timeout unless the request's `silence` says otherwise; a serial delegate queue keeps events ordered). Files in `Application Support/javc`, excluded from backup. Keys: a random 256-bit key in the Keychain (service `io.github.thedwz.javcchatbot`, account `javc-api-keys`, `AfterFirstUnlockThisDeviceOnly`), AES-GCM with CryptoKit. The key belongs to the signer, so re-signing with a different Apple ID makes the app ask for API keys again. `SandboxDocs` holds the sandbox pages, `SandboxFiles` their reply's files (see [rich-replies.md](rich-replies.md)). `keepAlive` is a `beginBackgroundTask`, about 30 seconds: iOS offers nothing longer for this. `saveFile` refuses while another screen is open, and a save screen that's swiped away counts as cancelled.
- **`MainViewController.swift`:** registers the sandbox scheme handler (docs and files), then replaces Capacitor's `bridge` script message handler with **`MainFrameOnly`**, which drops messages from any frame but the main one (iOS's equivalent of the Android gate). **`PermissionGuard`** wraps the UI delegate and denies media capture and device motion.
- **Other:** `SceneDelegate` creates the window and forwards `openURLContexts` to Capacitor for OAuth. `Info.plist` allows arbitrary loads (local servers), has the usage texts for the local network, camera, microphone and adding photos (iOS closes an app that lacks one it needs; attaching a file offers the camera) and the OAuth URL scheme, and takes its versions from build settings. The deployment target is iOS 17.5 (`project.pbxproj`).

## Platform comparison

| Concern | Desktop | Android | iOS |
| :-- | :-- | :-- | :-- |
| `window.api` | `preload.js` + IPC | `mobile/main.js` | `mobile/main.js` |
| Network | Node `fetch` | `HttpURLConnection` | `URLSession` |
| Files | `disk.js` | `getFilesDir()` | Application Support |
| Key encryption | `safeStorage` | Keystore AES-GCM | Keychain-held AES-GCM key |
| Sandbox doc URL | `chatbot-sandbox:` | `javc-sandbox.invalid` | `javc-sandbox:` |
| Bridge protection | context isolation | `WEB_MESSAGE_LISTENER` gate | `MainFrameOnly` |
| Permissions | handlers deny | Chrome client denies | `PermissionGuard` denies |
| Local MCP servers | yes | no | no |
| `attach_file` paths | yes (absolute path or `file:` URL) | no (http(s) URLs only) | no (http(s) URLs only) |
| OAuth return | loopback server | intent filter | URL scheme |

## Quirks

- `mobile/main.js` starts with a comment calling it the "Android entry point", but it serves iOS too.
- `ios/App/CapApp-SPM/Package.swift` declares `.iOS(.v15)`, while the Xcode target is 17.5.
- `MARKETING_VERSION 1.0` and build `1` in `project.pbxproj` are placeholders; only `mobile/ipa.mjs` sets real values.
