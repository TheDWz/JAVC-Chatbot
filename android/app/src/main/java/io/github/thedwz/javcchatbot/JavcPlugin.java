package io.github.thedwz.javcchatbot;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.text.TextUtils;
import android.util.Base64;
import android.webkit.WebResourceResponse;
import android.widget.Toast;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedWriter;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * What the page can't do on its own inside a WebView (mobile/native.js is the JavaScript side):
 * HTTP with a streamed body and no CORS, private files, Keystore-encrypted API keys, the rich-reply sandbox and the clipboard.
 * Capacitor only accepts calls from the app's own page (main frame, app origin), never from the sandboxed frames.
 */
@CapacitorPlugin(name = "Javc")
public class JavcPlugin extends Plugin {

    // ---- HTTP: resolves with {status, headers} as soon as they arrive, then streams the body as "http" events ----

    private final ExecutorService http = Executors.newCachedThreadPool();
    private final Map<String, HttpURLConnection> requests = new ConcurrentHashMap<>();
    private final Set<String> stopped = ConcurrentHashMap.newKeySet(); // stop requested; read by the worker while it streams
    private final Set<String> active = new HashSet<>(); // started and not finished; guards `stopped` (both under this lock)

    /**
     * Starts an HTTP request on its own thread. The call resolves with {status, headers} once they arrive; the body then
     * follows as "http" events ({id, type: data|end|error}), data as base64. Options: id, url, method, headers, body (text).
     */
    @PluginMethod
    public void httpStart(PluginCall call) {
        final String id = call.getString("id");
        final String url = call.getString("url");
        final String method = call.getString("method", "GET");
        final JSObject headers = call.getObject("headers", new JSObject());
        final String body = call.getString("body");
        final String redirect = call.getString("redirect", "follow"); // fetch's option: follow, manual (hand back the 3xx) or error
        if (id == null || url == null) {
            call.reject("Missing request id or URL");
            return;
        }
        synchronized (active) {
            active.add(id);
        }
        http.execute(() -> {
            HttpURLConnection conn = null;
            boolean answered = false;
            try {
                // Redirects are followed here: HttpURLConnection can't resend a streamed body, so it would hand back the 307 itself.
                URL origin = new URL(url), u = origin;
                String verb = method;
                byte[] sent = body != null ? body.getBytes(StandardCharsets.UTF_8) : null; // encoded once, however many hops
                Map<String, String> hs = new HashMap<>();
                for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                    String k = it.next();
                    hs.put(k, headers.getString(k));
                }
                int status;
                for (int hop = 0; ; hop++) {
                    if (!"http".equals(u.getProtocol()) && !"https".equals(u.getProtocol())) throw new IOException("Only http and https URLs are supported");
                    conn = (HttpURLConnection) u.openConnection();
                    requests.put(id, conn);
                    if (stopped.contains(id)) throw new IOException("Stopped");
                    conn.setConnectTimeout(30_000);
                    conn.setReadTimeout(300_000); // the same 5 minutes Node's fetch waits on the desktop
                    conn.setUseCaches(false);
                    conn.setInstanceFollowRedirects(false);
                    conn.setRequestMethod(verb);
                    for (Map.Entry<String, String> e : hs.entrySet()) conn.setRequestProperty(e.getKey(), e.getValue());
                    if (sent != null) {
                        conn.setDoOutput(true);
                        conn.setFixedLengthStreamingMode(sent.length);
                        try (OutputStream out = conn.getOutputStream()) {
                            out.write(sent);
                        }
                    }
                    status = conn.getResponseCode();
                    String loc = conn.getHeaderField("Location");
                    if (loc == null || (status != 301 && status != 302 && status != 303 && status != 307 && status != 308) || "manual".equals(redirect)) break;
                    if ("error".equals(redirect)) throw new IOException("Redirected to " + loc);
                    if (hop == 20) throw new IOException("Too many redirects"); // fetch's limit, as on the desktop
                    URL next = new URL(u, loc);
                    if ("https".equals(u.getProtocol()) && !"https".equals(next.getProtocol())) throw new IOException("Refused a redirect from https to " + next.getProtocol() + ", which would send the request unencrypted");
                    u = next;
                    conn.disconnect();
                    if ((status == 303 && !"HEAD".equals(verb)) || (status <= 302 && "POST".equals(verb))) { // as fetch: these become a GET without the body
                        verb = "GET";
                        sent = null;
                        hs.keySet().removeIf(k -> k.equalsIgnoreCase("Content-Type"));
                    }
                    if (!sameOrigin(origin, u)) hs.keySet().removeIf(k -> !CROSS_ORIGIN.contains(k.toLowerCase(Locale.ROOT))); // keys, tokens and sessions stay with the first origin
                }
                JSObject h = new JSObject();
                for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
                    if (e.getKey() != null && e.getValue() != null) h.put(e.getKey().toLowerCase(Locale.ROOT), TextUtils.join(", ", e.getValue()));
                }
                JSObject head = new JSObject();
                head.put("status", status);
                head.put("headers", h);
                answered = true;
                onMain(() -> call.resolve(head));

                InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                if (in != null) {
                    try (InputStream s = in) {
                        byte[] buf = new byte[16384];
                        for (int n; (n = s.read(buf)) != -1 && !stopped.contains(id); ) {
                            if (n > 0) emit(id, "data", Base64.encodeToString(buf, 0, n, Base64.NO_WRAP));
                        }
                    }
                }
                emit(id, "end", null);
            } catch (Exception | OutOfMemoryError e) { // a huge chat can exhaust memory; report it instead of crashing
                String msg = e instanceof OutOfMemoryError ? "Not enough memory: this chat is too large to send on this phone" : message(e);
                if (answered) emit(id, "error", msg);
                else onMain(() -> call.reject(msg));
            } finally {
                requests.remove(id);
                synchronized (active) {
                    active.remove(id);
                    stopped.remove(id);
                }
                if (conn != null) conn.disconnect();
            }
        });
    }

    /** The only request headers sent on after a redirect to another origin: a safelist, so no key header of any name slips through. */
    private static final Set<String> CROSS_ORIGIN = new HashSet<>(Arrays.asList("content-type", "accept", "anthropic-version", "anthropic-beta", "mcp-protocol-version"));

    /** Whether two URLs share scheme, host and port (a missing port counts as the scheme's default). */
    private static boolean sameOrigin(URL a, URL b) {
        int pa = a.getPort() == -1 ? a.getDefaultPort() : a.getPort(), pb = b.getPort() == -1 ? b.getDefaultPort() : b.getPort();
        return a.getProtocol().equals(b.getProtocol()) && a.getHost().equalsIgnoreCase(b.getHost()) && pa == pb;
    }

    /** Stops request `id`. A request that already finished is left alone, so nothing is remembered for it. */
    @PluginMethod
    public void httpAbort(PluginCall call) {
        String id = call.getString("id", "");
        synchronized (active) {
            if (active.contains(id)) stopped.add(id); // a request that hasn't connected yet sees this and doesn't start
        }
        HttpURLConnection conn = requests.remove(id);
        if (conn != null) http.execute(conn::disconnect); // disconnecting may wait on the network
        call.resolve();
    }

    /** The page is gone, and nothing can use the answers: stop every request. */
    @Override
    protected void handleOnDestroy() {
        synchronized (active) {
            stopped.addAll(active);
        }
        for (HttpURLConnection conn : requests.values()) http.execute(conn::disconnect);
        http.shutdown(); // a file still being saved finishes
    }

    /** Sends one "http" event for request `id`: data (base64), end, or error (with a message). */
    private void emit(String id, String type, String value) {
        JSObject ev = new JSObject();
        ev.put("id", id);
        ev.put("type", type);
        if (value != null) ev.put("data".equals(type) ? "data" : "message", value);
        onMain(() -> notifyListeners("http", ev));
    }

    /** Runs `r` on the main thread. Everything bound for the page goes this way, so events arrive in the order they were sent. */
    private void onMain(Runnable r) {
        getBridge().executeOnMainThread(r);
    }

    // ---- Files, inside the app's private storage only ----

    /** The file at `rel` inside the app's private files folder; anything that resolves outside it is refused. */
    private File fileAt(String rel) throws IOException {
        File base = getContext().getFilesDir().getCanonicalFile();
        File f = new File(base, rel == null ? "" : rel).getCanonicalFile();
        if (!f.equals(base) && !f.getPath().startsWith(base.getPath() + File.separator)) throw new IOException("Invalid file name");
        return f;
    }

    /** Reads a text file: {exists, text}. A missing file is {exists: false}, not an error. */
    @PluginMethod
    public void fsRead(PluginCall call) {
        try {
            File f = fileAt(call.getString("path"));
            JSObject r = new JSObject();
            r.put("exists", f.isFile());
            if (f.isFile()) r.put("text", new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8)); // one copy of the bytes, not two
            call.resolve(r);
        } catch (OutOfMemoryError e) {
            call.reject("Not enough memory: this chat is too large to open on this phone");
        } catch (Exception e) {
            call.reject(message(e));
        }
    }

    /** Writes a text file atomically: to a .tmp file first, then renamed over the old one, so a crash can't leave half a file. */
    @PluginMethod
    public void fsWrite(PluginCall call) {
        try {
            File f = fileAt(call.getString("path"));
            File tmp = new File(f.getPath() + ".tmp");
            File dir = f.getParentFile();
            if (dir != null && !dir.isDirectory() && !dir.mkdirs()) throw new IOException("Could not create " + dir.getName());
            try (FileOutputStream fos = new FileOutputStream(tmp); Writer w = new BufferedWriter(new OutputStreamWriter(fos, StandardCharsets.UTF_8), 65536)) {
                w.write(call.getString("text", "")); // encoded as it goes, instead of building the whole file as bytes first
                w.flush();
                fos.getFD().sync();
            }
            if (!tmp.renameTo(f)) throw new IOException("Could not save " + f.getName());
            call.resolve();
        } catch (OutOfMemoryError e) {
            call.reject("Not enough memory to save this chat on this phone");
        } catch (Exception e) {
            call.reject(message(e));
        }
    }

    /** Deletes a file; a file that is already gone is fine. */
    @PluginMethod
    public void fsRemove(PluginCall call) {
        try {
            File f = fileAt(call.getString("path"));
            if (f.exists() && !f.delete()) throw new IOException("Could not delete " + f.getName());
            call.resolve();
        } catch (Exception e) {
            call.reject(message(e));
        }
    }

    /** The names in a folder: {names}; a missing folder gives an empty list. */
    @PluginMethod
    public void fsList(PluginCall call) {
        try {
            String[] names = fileAt(call.getString("path", "")).list();
            JSObject r = new JSObject();
            r.put("names", new JSArray(Arrays.asList(names == null ? new String[0] : names)));
            call.resolve(r);
        } catch (Exception e) {
            call.reject(message(e));
        }
    }

    /** Renames a file, replacing any file already at the new name. */
    @PluginMethod
    public void fsRename(PluginCall call) {
        try {
            File from = fileAt(call.getString("from")), to = fileAt(call.getString("to"));
            if (!from.renameTo(to)) throw new IOException("Could not rename " + from.getName());
            call.resolve();
        } catch (Exception e) {
            call.reject(message(e));
        }
    }

    // ---- API keys: AES-GCM with a key that never leaves the Android Keystore; stored as base64(iv | ciphertext) ----

    private static final String KEY_ALIAS = "javc-api-keys";
    private static final int IV_BYTES = 12;

    /**
     * The app's AES key in the Android Keystore. With `create` it's made on first use, but never while saved data needs the old
     * one: the Keystore also reports a key as missing when it only fails for a moment, and a new key would replace it for good.
     */
    private SecretKey secretKey(boolean create) throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        KeyStore.Entry e = ks.getEntry(KEY_ALIAS, null);
        if (e instanceof KeyStore.SecretKeyEntry) return ((KeyStore.SecretKeyEntry) e).getSecretKey();
        if (!create || hasEncrypted("settings.json") || hasEncrypted("chatkey.json")) throw new IOException("Android's keystore didn't return this app's key");
        KeyGenerator g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        g.init(
            new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        );
        return g.generateKey();
    }

    /** Whether a settings file holds something encrypted with the Keystore key (a `keyEnc` field, see store.js and seal.js). */
    private boolean hasEncrypted(String name) throws IOException {
        File f = fileAt(name);
        return f.isFile() && new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8).matches("(?s).*\"keyEnc\"\\s*:\\s*\"[^\"].*");
    }

    /** Encrypts `text` with a fresh IV; returns base64(iv | ciphertext). */
    private String encryptText(String text) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, secretKey(true));
        byte[] iv = c.getIV(), ct = c.doFinal(text.getBytes(StandardCharsets.UTF_8));
        if (iv.length != IV_BYTES) throw new IllegalStateException("Unexpected IV length");
        byte[] out = new byte[iv.length + ct.length];
        System.arraycopy(iv, 0, out, 0, iv.length);
        System.arraycopy(ct, 0, out, iv.length, ct.length);
        return Base64.encodeToString(out, Base64.NO_WRAP);
    }

    /** Decrypts what encryptText produced; throws if the data was changed or the key is not the one it was made with. */
    private String decryptText(String data) throws Exception {
        byte[] all = Base64.decode(data, Base64.NO_WRAP);
        if (all.length <= IV_BYTES) throw new IllegalArgumentException("Not an encrypted key");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, secretKey(false), new GCMParameterSpec(128, all, 0, IV_BYTES));
        return new String(c.doFinal(all, IV_BYTES, all.length - IV_BYTES), StandardCharsets.UTF_8);
    }

    /** Whether the Keystore works on this device: {available}. Some devices have a broken one, so this is a real round trip. */
    @PluginMethod
    public void cryptoAvailable(PluginCall call) {
        boolean ok;
        try {
            ok = "javc".equals(decryptText(encryptText("javc"))); // some devices have a broken Keystore; test it once
        } catch (Exception e) {
            ok = false;
        }
        JSObject r = new JSObject();
        r.put("available", ok);
        call.resolve(r);
    }

    /** Encrypts an API key: {text} in, {data} out. */
    @PluginMethod
    public void encrypt(PluginCall call) {
        try {
            JSObject r = new JSObject();
            r.put("data", encryptText(call.getString("text", "")));
            call.resolve(r);
        } catch (Exception e) {
            call.reject(message(e));
        }
    }

    /** Decrypts an API key: {data} in, {text} out. */
    @PluginMethod
    public void decrypt(PluginCall call) {
        try {
            JSObject r = new JSObject();
            r.put("text", decryptText(call.getString("data", "")));
            call.resolve(r);
        } catch (Exception e) {
            call.reject(message(e));
        }
    }

    // ---- Rich replies: model-written pages served from their own host, in an opaque sandboxed origin (like the desktop) ----

    static final String SANDBOX_HOST = "javc-sandbox.invalid"; // must match SANDBOX in mobile/build.mjs
    private static final int SANDBOX_MAX = 2_100_000; // the page limits the model's HTML to 2,000,000 characters
    private static final String SANDBOX_CSP = "sandbox allow-scripts"; // every page gets at least this; Lib.richDoc adds the CSS/JS-off rules
    private static final Map<String, String[]> docs = Collections.synchronizedMap( // id -> {html, csp}, least recently used first
        new LinkedHashMap<String, String[]>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<String, String[]> eldest) {
                return size() > 300;
            }
        }
    );

    /**
     * Stores a rich-reply page and its Content-Security-Policy ({html, csp}) and returns its URL ({url}). The policy must be
     * "sandbox allow-scripts", optionally followed by more rules, so every page runs in an opaque origin.
     */
    @PluginMethod
    public void sandboxCreate(PluginCall call) {
        String html = call.getString("html");
        String csp = call.getString("csp", SANDBOX_CSP);
        if (html == null || html.length() > SANDBOX_MAX) {
            call.reject("This content is too large to display");
            return;
        }
        boolean sandboxed = csp.equals(SANDBOX_CSP) || csp.startsWith(SANDBOX_CSP + "; ");
        if (!sandboxed || csp.indexOf('\r') >= 0 || csp.indexOf('\n') >= 0) {
            call.reject("Invalid sandbox policy");
            return;
        }
        String id;
        try { // the same page gets the same id, so re-renders reuse it instead of filling the store with copies
            id = String.format("%064x", new BigInteger(1, MessageDigest.getInstance("SHA-256").digest((csp + "\n" + html).getBytes(StandardCharsets.UTF_8))));
        } catch (Exception e) {
            call.reject(message(e));
            return;
        }
        docs.put(id, new String[] { html, csp });
        JSObject r = new JSObject();
        r.put("url", "https://" + SANDBOX_HOST + "/doc/" + id);
        call.resolve(r);
    }

    // Files the model attached to a reply, for its rich pages: "<token>/<name>" -> file, least recently used first, 150 MB at most.
    private static final long FILES_MAX = 150L * 1024 * 1024;
    private static final class Held {
        final String mime;
        final byte[] bytes;
        Held(String mime, byte[] bytes) { this.mime = mime; this.bytes = bytes; }
    }
    private static final LinkedHashMap<String, Held> files = new LinkedHashMap<>(16, 0.75f, true); // guarded by itself
    private static long filesBytes = 0;

    /**
     * Holds a reply's file for its rich pages ({key: "<token>/<name>", mime, data: base64}) and returns {held: true, url}.
     * Without data it only says whether the file is still held ({held, url}), so the page can skip sending it again.
     */
    @PluginMethod
    public void sandboxFile(PluginCall call) {
        String key = call.getString("key", ""), data = call.getString("data"), mime = call.getString("mime", "");
        if (!key.matches("[0-9a-f-]{36}/\\w[\\w.-]{0,99}")) {
            call.reject("Invalid file");
            return;
        }
        JSObject r = new JSObject();
        r.put("url", "https://" + SANDBOX_HOST + "/file/" + key);
        if (data == null) {
            synchronized (files) { r.put("held", files.get(key) != null); }
            call.resolve(r);
            return;
        }
        byte[] bytes;
        try { bytes = Base64.decode(data, Base64.DEFAULT); } catch (IllegalArgumentException | OutOfMemoryError e) {
            call.reject(e instanceof OutOfMemoryError ? "Not enough memory to show this file on this phone" : "Invalid file");
            return;
        }
        Held f = new Held(mime.matches("[\\w.+-]+/[\\w.+-]+") ? mime : "application/octet-stream", bytes);
        synchronized (files) {
            Held old = files.put(key, f);
            filesBytes += bytes.length - (old != null ? old.bytes.length : 0);
            Iterator<Map.Entry<String, Held>> it = files.entrySet().iterator();
            while (filesBytes > FILES_MAX && it.hasNext()) {
                Map.Entry<String, Held> e = it.next();
                if (e.getKey().equals(key)) continue;
                filesBytes -= e.getValue().bytes.length;
                it.remove();
            }
        }
        r.put("held", true);
        call.resolve(r);
    }

    /** The response for a request to the sandbox host: the stored page with its policy, a held file, or a 404. Called by MainActivity's WebViewClient. */
    static WebResourceResponse serveSandbox(Uri url) {
        String path = url.getPath();
        if (path != null && path.startsWith("/file/")) { // a frame (opaque origin) fetches it, so CORS; `sandbox` keeps an HTML file from running as a page
            Held f;
            synchronized (files) { f = files.get(path.substring(6)); }
            Map<String, String> h = new HashMap<>();
            h.put("Access-Control-Allow-Origin", "*");
            h.put("Content-Security-Policy", "sandbox");
            h.put("X-Content-Type-Options", "nosniff");
            h.put("Cache-Control", "no-store");
            if (f == null) return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", h, new ByteArrayInputStream(new byte[0]));
            return new WebResourceResponse(f.mime, null, 200, "OK", h, new ByteArrayInputStream(f.bytes));
        }
        String[] doc = path != null && path.startsWith("/doc/") ? docs.get(path.substring(5)) : null;
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Security-Policy", doc != null ? doc[1] : SANDBOX_CSP);
        headers.put("Cache-Control", "no-store");
        if (doc == null) return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers, new ByteArrayInputStream(new byte[0]));
        return new WebResourceResponse("text/html", "utf-8", 200, "OK", headers, new ByteArrayInputStream(doc[0].getBytes(StandardCharsets.UTF_8)));
    }

    // ---- Clipboard ----

    private final Map<String, String> saving = new ConcurrentHashMap<>(); // the data of a saveFile call whose save screen is open, by callback id

    /**
     * Saves {data} (text, or bytes as base64 when {base64} is true) to a file the user picks with the system's save screen,
     * suggesting {name} with type {mime}. Resolves {saved: false} if they cancel. Used for chat exports and attached files.
     */
    @PluginMethod
    public void saveFile(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(call.getString("mime", "application/octet-stream"))
            .putExtra(Intent.EXTRA_TITLE, call.getString("name", "export"));
        // Capacitor puts an open call's options in the activity's saved state, where more than about 100 KB crashes the app
        saving.put(call.getCallbackId(), call.getString("data", ""));
        call.getData().remove("data");
        try {
            startActivityForResult(call, intent, "saveFileDone");
        } catch (ActivityNotFoundException e) {
            saving.remove(call.getCallbackId());
            call.reject("There's no app to save files with");
        }
    }

    @ActivityCallback
    private void saveFileDone(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = result.getResultCode() == Activity.RESULT_OK && result.getData() != null ? result.getData().getData() : null;
        String data = saving.remove(call.getCallbackId());
        boolean base64 = Boolean.TRUE.equals(call.getBoolean("base64", false));
        getBridge().releaseCall(call); // Capacitor keeps a call saved for an activity; drop it so the export text isn't held
        if (uri == null) {
            JSObject r = new JSObject();
            r.put("saved", false);
            call.resolve(r);
            return;
        }
        if (data == null) { // Android closed the app behind the save screen, and the data and the page that asked went with it
            Toast.makeText(getContext(), "Not saved: Android closed the app in the meantime. Try again.", Toast.LENGTH_LONG).show();
            return;
        }
        http.execute(() -> { // off the main thread: an export with images can be many megabytes
            try (OutputStream out = openEmpty(uri)) {
                out.write(base64 ? Base64.decode(data, Base64.DEFAULT) : data.getBytes(StandardCharsets.UTF_8));
            } catch (Exception | OutOfMemoryError e) { // includes an error from close(), which is when some providers write the file
                call.reject(e instanceof OutOfMemoryError ? "Not enough memory to save this file on this phone" : message(e));
                return;
            }
            JSObject r = new JSObject();
            r.put("saved", true);
            call.resolve(r);
        });
    }

    /** Opens a document for writing with nothing left of what it held: the user may have picked an existing, longer file. */
    private OutputStream openEmpty(Uri uri) throws IOException {
        try {
            OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt");
            if (out != null) return out;
        } catch (Exception e) {} // some providers (Drive) refuse "wt"
        OutputStream out = getContext().getContentResolver().openOutputStream(uri, "w"); // since Android 10 this alone may keep the old end
        if (out == null) throw new IOException("Could not open the file");
        try {
            if (out instanceof FileOutputStream) ((FileOutputStream) out).getChannel().truncate(0);
        } catch (IOException e) {} // a pipe to the provider, which has nothing to cut
        return out;
    }

    /** Copies {text} to the clipboard. */
    @PluginMethod
    public void copyText(PluginCall call) {
        String text = call.getString("text", "");
        onMain(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
                cm.setPrimaryClip(ClipData.newPlainText("JAVC Chatbot", text));
                call.resolve();
            } catch (Exception e) {
                call.reject(message(e));
            }
        });
    }

    // ---- Browser ----

    /** Opens {url} (http or https only) in the browser, for MCP sign-in pages. */
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (!url.startsWith("https://") && !url.startsWith("http://")) {
            call.reject("Only web addresses can be opened");
            return;
        }
        onMain(() -> {
            try {
                getActivity().startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                call.resolve();
            } catch (ActivityNotFoundException e) {
                call.reject("There's no browser to open the sign-in page");
            }
        });
    }

    /** A readable message for an error, falling back to its type when it has none. */
    private static String message(Throwable e) {
        return e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
    }
}
