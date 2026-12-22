const { app, clipboard, BrowserWindow, dialog, ipcMain, safeStorage, protocol, session, shell } = require('electron');
const { createHash } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const undici = require('undici');
const api = require('./api');
const Lib = require('./lib');
const makeChats = require('./chats');
const makeStore = require('./store');
const { makeChatSeal } = require('./seal');
const Backup = require('./backup');
const Mcp = require('./mcp');
const Make = require('./make');
const { followed } = require('./net');
const { makeDisk, migrateLegacy } = require('./disk');

// One app at a time: two would overwrite each other's settings and chats. A second launch shows the first one's window. Before anything touches the data folder.
if (!app.requestSingleInstanceLock()) process.exit(0);
app.on('second-instance', () => {
  const [win] = BrowserWindow.getAllWindows();
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

const netFetch = followed(fetch);
// MCP tools may work for longer than fetch's 5 minutes without sending anything: those requests carry `silence` (mcp.js).
// The undici package, since Node doesn't expose the one behind fetch, and with its own fetch, since an Agent goes with its version's.
const patient = new undici.Agent({ headersTimeout: Mcp.SILENCE, bodyTimeout: Mcp.SILENCE });
const mcpFetch = followed((url, { silence, ...opts } = {}) => (silence ? /** @type {any} */ (undici.fetch(url, { ...opts, dispatcher: patient })) : fetch(url, opts)));

// Rich replies (HTML/CSS/JS from the model) run in sandboxed iframes loaded from this scheme. Being a non-local scheme,
// the documents don't inherit the app's CSP; the `sandbox` header and attribute keep them in an opaque origin with no access to the app.
// corsEnabled and stream: a frame (opaque origin) can fetch its reply's files from chatbot-sandbox://file/<token>/<name>.
protocol.registerSchemesAsPrivileged([{ scheme: 'chatbot-sandbox', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
const richDocs = new Map(); // id -> {doc, csp}; the page and its CSP come from Lib.richDoc, shared with the Android app
const frameFiles = new Map(), fileTokens = new Map(); // token -> {name: {ref, mime}}: what the frames of one reply may load (Lib.richFiles)
/** Stores a rich block's page and returns the chatbot-sandbox: URL it's served from (the 300 most recently used are kept). `files` are its reply's attachments. */
ipcMain.handle('sandbox:create', async (_e, html, color, scheme, flags, files) => {
  if (typeof html !== 'string' || html.length > Lib.RICH_MAX) throw new Error('This content is too large to display');
  const use = Lib.richFiles(html, files, fileTokens);
  if (use) { frameFiles.delete(use.token); frameFiles.set(use.token, use.files); } // re-set: the Map's order is the eviction order, as for richDocs
  for (const m of [frameFiles, fileTokens]) if (m.size > 300) m.delete(m.keys().next().value);
  const rec = await Lib.richDoc(html, color, scheme, flags, use ? Object.fromEntries(Object.keys(use.files).map((n) => [n, `chatbot-sandbox://file/${use.token}/${n}`])) : {});
  const id = createHash('sha256').update(rec.csp + '\n' + rec.doc).digest('hex'); // the same page gets the same id, so re-renders reuse it
  richDocs.delete(id); richDocs.set(id, rec); // re-set: the Map's order is the eviction order
  if (richDocs.size > 300) richDocs.delete(richDocs.keys().next().value);
  return 'chatbot-sandbox://doc/' + id;
});

try { // the app was called "chatbot" before the JAVC rename; bring its settings and chats along
  const moved = migrateLegacy(path.join(app.getPath('appData'), 'chatbot'), app.getPath('userData'));
  if (moved.length) console.log('Moved from the old chatbot folder:', moved.join(', '));
} catch (e) { console.error('Could not move data from the old chatbot folder:', e); }

/** The OS keyring (DPAPI on Windows, the Secret Service or KWallet on Linux): wraps API keys and the chat key. */
const keyring = {
  available: () => safeStorage.isEncryptionAvailable(),
  enc: (t) => safeStorage.encryptString(t).toString('base64'),
  dec: (b) => safeStorage.decryptString(Buffer.from(b, 'base64')),
};
const store = makeStore({ io: makeDisk(app.getPath('userData')), crypto: keyring });
/** The keyring as the chat key sees it: Linux's 'basic_text' store uses a fixed built-in key, so it isn't one (the key stays plain, and moves into a real keyring once there is one). */
const chatKeyring = { ...keyring, available: () => keyring.available() && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') };
// Chats are encrypted with a key the keyring wraps (seal.js). It loads on first use, after the app is ready, as Linux's keyring needs.
const seal = makeChatSeal({ io: makeDisk(app.getPath('userData')), crypto: chatKeyring, chats: makeDisk(path.join(app.getPath('userData'), 'chats')) });

/** The settings for the page, with any one-time notice (such as a damaged settings file). */
ipcMain.handle('settings:get', async () => {
  const st = await store.get();
  await chats.list().catch(() => {}); // loads the chat key (if there are chats) and sets aside ones it can't decrypt, for their notices; the page reports list errors
  expireMade();
  return { ...st, notice: [store.takeNotice(), seal.takeNotice()].filter(Boolean).join(' ') };
});
ipcMain.handle('settings:patch', async (_e, patch) => { const st = await store.patch(patch); if (patch?.files) expireMade(); return st; });
ipcMain.handle('profiles:save', (_e, p) => store.saveProfile(p));
ipcMain.handle('personas:save', (_e, p) => store.savePersona(p));
ipcMain.handle('personas:delete', (_e, id) => store.deletePersona(id));
ipcMain.handle('profiles:delete', (_e, id) => store.deleteProfile(id));
ipcMain.handle('profiles:activate', (_e, id) => store.activate(id));
ipcMain.handle('profiles:key', (_e, id) => store.key(id));
ipcMain.handle('search:save', (_e, p) => store.saveSearch(p));
ipcMain.handle('search:key', () => store.searchKey());
ipcMain.handle('clipboard:write', (_e, text) => clipboard.writeText(String(text ?? '')));
ipcMain.handle('models:list', async (_e, profileId) => { const s = await store.load({ profileId }); return api.listModelsDetailed(s.endpoint, s.key, netFetch); });

const running = new Map(); // request id -> AbortController, so the Stop button can cancel a reply
ipcMain.handle('chat:abort', (_e, id) => running.get(id)?.abort());
/** Streams a reply: deltas go to the page as 'chat:delta' events; resolves to the full reply. `opts.summary` ({profileId, model}) writes a summary instead. */
ipcMain.handle('chat:send', async (e, id, messages, opts) => {
  const ctl = new AbortController();
  running.set(id, ctl); // before any await, so Stop works from the first moment
  const onDelta = (d) => { if (!e.sender.isDestroyed()) e.sender.send('chat:delta', id, d); };
  try {
    const sum = opts?.summary, s = await store.load(sum ? { profileId: sum.profileId } : { search: !!opts?.search });
    const { model, extra, search, mcp, files } = api.requestArgs(s, opts);
    const tools = mcp || files ? await Mcp.replyTools(hub, store, { approve: approver(e.sender), onDelta, signal: ctl.signal, readFile, mcp, ...(files && { make: (a) => Make.makeFile(a, loadMake) }) }) : undefined;
    return await chats.keepFiles(await api.chatStream(s.endpoint, s.key, model, messages, extra, onDelta, netFetch, ctl.signal, search, tools));
  } finally { running.delete(id); }
});

let makeLibs = null;
/** The libraries create_file uses (make.js), loaded with its first file. pdfmake reads only its own fonts and fetches nothing. */
const loadMake = () => (makeLibs ??= Promise.resolve().then(() => {
  const pdfmake = require('pdfmake'), fonts = require('pdfmake/fonts/Roboto.js'), dir = path.resolve(path.dirname(fonts.Roboto.normal)); // resolved like the paths it's checked against (Windows mixes \ and /)
  pdfmake.setFonts(fonts); pdfmake.setUrlAccessPolicy(() => false); pdfmake.setLocalAccessPolicy((p) => path.resolve(p).startsWith(dir + path.sep));
  return { pdfmake, PptxGenJS: require('pptxgenjs'), JSZip: require('jszip'), marked: require('marked').marked };
}).catch((e) => { makeLibs = null; throw e; }));
/** Deletes the files the model created that are older than Settings → Tools allows; a failure only goes to the log. */
async function expireMade() {
  try { const n = await chats.expire((await store.filesForReply()).keepDays); if (n) console.log(`Deleted ${n} created file${n === 1 ? '' : 's'} past their time`); }
  catch (e) { console.error('Could not delete old created files:', e.message); }
}

/** A file attach_file names: an absolute path (or file: URL) on this computer, or an http(s) URL. The user approved it first. */
async function readFile(ref, signal) {
  const p = ref.path ?? (/^file:/i.test(ref.url) ? fileURLToPath(ref.url) : null);
  if (p === null) return Mcp.fetchFile(ref.url, netFetch, signal, undefined, ref.redirectedFrom);
  if (!path.isAbsolute(p)) throw new Error('Give the full path, starting from the root.');
  const st = await fs.promises.stat(p);
  if (!st.isFile()) throw new Error("That isn't a file.");
  if (st.size > Mcp.FILE_MAX) throw new Error('The file is over 50 MB.');
  return Mcp.fileFrom(path.basename(p), null, await fs.promises.readFile(p));
}

// ---- MCP servers: local ones run as child processes of this one ----
const win32 = process.platform === 'win32';
let loginPath = null;
/** The login shell's PATH, read once: an app started from the desktop menu misses what nvm, ~/.local/bin and the like add. */
const shellPath = () => (loginPath ??= win32 ? Promise.resolve(process.env.PATH || '') : new Promise((resolve) => {
  let out = '';
  const found = () => /__P__(.*)__P__/s.exec(out)?.[1]; // .bashrc may print things of its own around it
  const done = () => resolve([...new Set([found(), process.env.PATH].filter(Boolean).join(path.delimiter).split(path.delimiter))].join(path.delimiter));
  // SIGKILL: an interactive shell ignores SIGTERM. The callback waits for the output to end, which something .bashrc started can hold open, so it isn't relied on.
  const shell = execFile(process.env.SHELL || '/bin/bash', ['-ilc', 'printf "__P__%s__P__" "$PATH"'], { timeout: 5000, killSignal: 'SIGKILL' }, done);
  shell.stdout?.on('data', (d) => { out += d; if (found() !== undefined) done(); });
  setTimeout(done, 5500);
}));
const quoteWin = (a) => (!a || /[\s"&|<>^]/.test(a) ? '"' + a.replace(/"/g, '""') + '"' : a);
const hub = Mcp.makeHub({
  fetchFn: mcpFetch,
  spawn: async (command, args, env) => {
    const opts = { env: { ...process.env, PATH: await shellPath(), ...env }, stdio: /** @type {['pipe', 'pipe', 'pipe']} */ (['pipe', 'pipe', 'pipe']), windowsHide: true };
    // shortcut: Windows goes through cmd so npx.cmd and uvx.exe resolve; quoting covers spaces and quotes, revisit if a server's args still break
    if (win32) return spawn([command, ...args].map(quoteWin).join(' '), { ...opts, shell: true });
    // its own process group, so SIGTERM/SIGKILL also reach the server that npx/uvx start under them
    // shortcut: on Windows only cmd.exe is killed; a server that ignores stdin closing outlives it, use taskkill /T if that bites
    const child = spawn(command, args, { ...opts, detached: true });
    child.kill = (sig) => { try { if (child.pid) process.kill(-child.pid, sig); return true; } catch { return false; } };
    return child;
  },
  auth: { get: (name) => store.mcpTokens(name), save: (name, tokens) => store.saveMcpTokens(name, tokens) },
});
/** Catches the browser's return from a sign-in on a one-time page on 127.0.0.1 (a loopback redirect, as OAuth asks of desktop apps). */
const listen = () => new Promise((resolve, reject) => {
  let got; const next = new Promise((r) => { got = r; });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
    const ok = u.searchParams.has('code');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><title>JAVC Chatbot</title><body style="font:16px system-ui;margin:3em;text-align:center">${ok ? 'Signed in. You can close this tab and go back to JAVC Chatbot.' : "Sign-in didn't finish. Go back to JAVC Chatbot to see why."}</body>`);
    got(new URL(req.url || '/', `http://127.0.0.1:${/** @type {any} */ (srv.address()).port}`).href);
  });
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => resolve({ uri: `http://127.0.0.1:${/** @type {any} */ (srv.address()).port}/callback`, next, close: () => { srv.close(); srv.closeAllConnections(); } })); // the browser may keep its connection open
});
const openUrl = (url) => { if (!/^https?:/i.test(url)) throw new Error("The sign-in page isn't a web address"); return shell.openExternal(url); };
const mcpReady = async () => { hub.configure(await store.mcpServers()); return hub; };
ipcMain.handle('mcp:config', () => store.mcpConfig());
ipcMain.handle('mcp:save', async (_e, p) => { const v = await store.saveMcp(p); await mcpReady(); return v; });
ipcMain.handle('mcp:status', async () => (await mcpReady()).status());
ipcMain.handle('mcp:reload', async () => { await (await mcpReady()).reload(); return hub.status(); });
ipcMain.handle('mcp:signin', async (_e, name) => { await (await mcpReady()).signIn(name, { openUrl, listen }); return hub.status(); });
ipcMain.handle('mcp:signout', async (_e, name) => { await (await mcpReady()).signOut(name); return hub.status(); });
const asking = new Map(); // approval id -> resolve, while the page shows the dialog
ipcMain.handle('mcp:answer', (_e, id, answer) => asking.get(id)?.(answer));
/** Asks the page whether a tool may run: 'once' | 'always' | 'deny'. A page that closes or crashes meanwhile denies. */
const approver = (sender) => async (info) => {
  if (sender.isDestroyed()) return 'deny';
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  return new Promise((resolve) => {
    const done = (a) => { sender.off('destroyed', gone); sender.off('render-process-gone', gone); resolve(['once', 'always'].includes(a) ? a : 'deny'); };
    const gone = () => done('deny');
    asking.set(id, done);
    sender.once('destroyed', gone); sender.once('render-process-gone', gone);
    sender.send('mcp:approve', id, info);
  }).finally(() => asking.delete(id));
};
let quitting = false;
app.on('before-quit', (e) => { // stop the servers first; before-quit doesn't wait for promises by itself
  if (quitting) return;
  quitting = true; e.preventDefault();
  app.releaseSingleInstanceLock(); // starting the app again while the servers stop must open a window
  Promise.race([hub.closeAll(), new Promise((r) => setTimeout(r, 5000))]).finally(() => app.quit());
});

const chats = makeChats(seal.io);
/** Writes every chat to a file the user picks: JSON, text, or JSON locked with a passphrase (backup.js). */
ipcMain.handle('chats:export', async (e, opts) => {
  const { name, mime } = Backup.exportName({ format: opts?.format, passphrase: opts?.passphrase });
  const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), { // first, so a cancel skips the reading and the passphrase hashing
    defaultPath: path.join(app.getPath('documents'), name),
    filters: [mime === 'application/json' ? { name: 'Chat export', extensions: ['json'] } : { name: 'Text', extensions: ['txt'] }],
  });
  if (r.canceled || !r.filePath) return { saved: false };
  const { chats: all, missed, files, filesMissed } = await Backup.collect(chats, opts?.format !== 'txt' || !!opts?.passphrase); // a text export lists files by name only
  const file = await Backup.buildExport(all, { format: opts?.format, passphrase: opts?.passphrase, names: Backup.personaNames((await store.get()).personas), files });
  await fs.promises.writeFile(r.filePath, file.text, { mode: 0o600 });
  await fs.promises.chmod(r.filePath, 0o600); // the mode only applies to a new file; an overwritten one keeps its old permissions
  return { saved: true, count: all.length, missed, filesMissed };
});
ipcMain.handle('chats:import', async (_e, text, passphrase) => Backup.mergeInto(chats, await Backup.readExport(text, passphrase)));
ipcMain.handle('chats:status', () => seal.status());
ipcMain.handle('chats:resetKey', () => seal.reset()); // keyring: false for Linux basic_text too (chatKeyring)
ipcMain.handle('chats:list', () => chats.list());
ipcMain.handle('chats:load', (_e, id) => chats.load(id));
ipcMain.handle('chats:save', (_e, chat) => chats.save(chat));
ipcMain.handle('chats:delete', (_e, id) => chats.remove(id));
ipcMain.handle('file:read', (_e, ref) => chats.readFile(ref));
/** Saves a file the model attached where the user picks; resolves {saved}. */
ipcMain.handle('file:save', async (e, ref, name, mime) => {
  const data = await chats.readFile(ref), file = Mcp.cleanName(name, 'file'), ext = path.extname(file).slice(1);
  const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
    defaultPath: path.join(app.getPath('downloads'), file), ...(ext && { filters: [{ name: String(mime || 'File'), extensions: [ext] }] }),
  });
  if (r.canceled || !r.filePath) return { saved: false };
  await fs.promises.writeFile(r.filePath, Buffer.from(data, 'base64'));
  return { saved: true };
});

ipcMain.handle('pdf:extract', async (_e, buf) => {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buf) });
  try { return (await parser.getText()).text; }
  finally { await parser.destroy(); }
});

app.whenReady().then(() => {
  chats.upgrade().then((n) => { if (n) console.log(`Encrypted ${n} chat files`); }, (e) => console.error('Could not encrypt the saved chats:', e));
  setInterval(expireMade, 3600_000); // and once when the page loads (settings:get), and when the setting changes
  const win = new BrowserWindow({
    width: 900, height: 700, backgroundColor: '#15161a', autoHideMenuBar: true,
    // shortcut: Wayland ignores this and uses the .desktop file's icon; it matters on Windows and X11.
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenu(null);
  protocol.handle('chatbot-sandbox', async (req) => {
    const u = new URL(req.url);
    if (u.host === 'file') { // a reply's file, only under the token its frames were given; `sandbox` keeps an HTML file from running as a page
      const [, token, name] = u.pathname.split('/'), map = frameFiles.get(token), f = map && Object.hasOwn(map, name) ? map[name] : null;
      const headers = { 'access-control-allow-origin': '*', 'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' };
      try { if (f) return new Response(Buffer.from(await chats.readFile(f.ref), 'base64'), { headers: { ...headers, 'content-type': f.mime } }); } catch {}
      return new Response('Not found', { status: 404, headers });
    }
    const id = u.pathname.slice(1), rec = richDocs.get(id);
    if (rec) { richDocs.delete(id); richDocs.set(id, rec); } // showing a page counts as using it, as on Android
    return rec
      ? new Response(rec.doc, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': rec.csp } })
      : new Response('Not found', { status: 404 });
  });
  // Rich content gets no camera, microphone, location, notifications, etc.
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  // A clicked link opens in the system browser; the app window never navigates away.
  const external = (url) => { if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (url !== win.webContents.getURL()) { e.preventDefault(); external(url); } });
  win.loadFile('index.html');
});

app.on('window-all-closed', () => app.quit());
