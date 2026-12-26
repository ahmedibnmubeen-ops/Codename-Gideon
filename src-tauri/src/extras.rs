use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::scope;

type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<String>>>>;

/// Local, token-protected endpoint on 127.0.0.1:
/// - /<token>/<console id>/<event>: the agent CLIs' own hooks (body = hook JSON);
/// - /<token>/api: the control API used by the `gideon` command (body = {cmd, args, caller});
/// - /<token>/free/v1/...: Claude Code's API calls in free mode (freeproxy.rs).
pub struct HookServer {
    port: u16,
    token: String,
    pending: Pending,
}

impl HookServer {
    pub fn api_url(&self) -> String {
        format!("http://127.0.0.1:{}/{}/api", self.port, self.token)
    }
    pub fn free_url(&self) -> String {
        format!("http://127.0.0.1:{}/{}/free", self.port, self.token)
    }
}

#[derive(Clone, serde::Serialize)]
struct ApiCall {
    rid: u64,
    body: String,
}
static RID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, serde::Serialize)]
struct HookEvent {
    id: String,
    event: String,
    body: String,
}

pub fn start_hook_server(app: AppHandle) -> HookServer {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind hook server");
    let port = listener.local_addr().unwrap().port();
    // Per-launch secret so other local processes can't fake agent status: 128 random bits from the OS, as 32 hex chars.
    let mut raw = [0u8; 16];
    getrandom::getrandom(&mut raw).expect("OS random number generator");
    let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    let pending: Pending = Arc::default();
    let server = HookServer { port, token: token.clone(), pending: pending.clone() };
    write_cli(&app, &server.api_url());
    let t = token;
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (app, t, pending) = (app.clone(), t.clone(), pending.clone());
            std::thread::spawn(move || serve(stream, &t, &app, &pending));
        }
    });
    server
}

fn serve(s: TcpStream, token: &str, app: &AppHandle, pending: &Pending) -> Option<()> {
    let (mut s, method, path, headers, body) = read_request(s, token)?;
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    match parts[..] {
        [t, "free", "v1", ref rest @ ..] if t == token => crate::freeproxy::serve(app, s, &method, rest, &headers, &body),
        [t, "api"] if t == token => {
            // Hand the call to the UI (which owns the board) and wait for its answer.
            let rid = RID.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = mpsc::channel();
            pending.lock_ok().insert(rid, tx);
            let _ = app.emit("api-call", ApiCall { rid, body: String::from_utf8_lossy(&body).into() });
            let reply = rx
                .recv_timeout(std::time::Duration::from_secs(300))
                .unwrap_or_else(|_| r#"{"ok":false,"error":"Gideon did not answer in time"}"#.into());
            pending.lock_ok().remove(&rid);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                reply.len()
            );
            s.write_all(head.as_bytes()).ok()?;
            s.write_all(reply.as_bytes()).ok()
        }
        [t, id, event] if t == token => {
            let _ = s.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            let _ = app.emit("agent-hook", HookEvent { id: id.into(), event: event.into(), body: String::from_utf8_lossy(&body).into() });
            Some(())
        }
        _ => s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").ok(),
    }
}

/// The UI's answer to an `api-call`.
#[tauri::command]
pub fn api_reply(hooks: State<HookServer>, rid: u64, json: String) {
    if let Some(tx) = hooks.pending.lock_ok().remove(&rid) {
        let _ = tx.send(json);
    }
}

#[tauri::command]
pub fn make_dir(app: AppHandle, path: String) -> Result<(), String> {
    check_path(&app, &path)?;
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_file(app: AppHandle, path: String) -> Result<(), String> {
    check_path(&app, &path)?;
    std::fs::remove_file(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn home_dir() -> String {
    std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default()
}

/// The `gideon` command: small scripts in <app data>/bin that post to the control API.
/// Consoles get that folder on PATH and PADDOCK_API set; outside Gideon the scripts read api.json.
const CLI_PS1: &str = r#"# Gideon CLI: talks to the running Gideon app over its local, token-protected API.
$api = $env:PADDOCK_API
if (-not $api) {
  $cfg = Join-Path $PSScriptRoot '..\api.json'
  if (-not (Test-Path $cfg)) { [Console]::Error.WriteLine('Gideon is not running.'); exit 2 }
  $api = (Get-Content $cfg -Raw | ConvertFrom-Json).url
}
$a = @($args)
if ($a.Count -eq 0) { $a = @('help') }
$body = @{ cmd = [string]$a[0]; args = @($a | Select-Object -Skip 1 | ForEach-Object { [string]$_ }); caller = "$env:PADDOCK_CONSOLE_ID" } | ConvertTo-Json -Compress
try {
  $r = Invoke-RestMethod -Method Post -Uri $api -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType 'application/json; charset=utf-8' -TimeoutSec 310
} catch { [Console]::Error.WriteLine("Gideon is not reachable: $_"); exit 2 }
if ($r.ok) { if ($r.text) { $r.text } } else { [Console]::Error.WriteLine($r.error); exit 1 }
"#;
const CLI_CMD: &str = "@powershell -NoProfile -ExecutionPolicy Bypass -File \"%~dpn0.ps1\" %*\r\n";
const CLI_SH: &str = r#"#!/bin/sh
# Gideon CLI: talks to the running Gideon app over its local, token-protected API.
api="${PADDOCK_API:-$(sed -n 's/.*"url" *: *"\([^"]*\)".*/\1/p' "$(dirname "$0")/../api.json" 2>/dev/null)}"
[ -n "$api" ] || { echo "Gideon is not running." >&2; exit 2; }
esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
cmd="${1:-help}"; [ $# -gt 0 ] && shift
args=""; for a in "$@"; do args="$args${args:+,}\"$(esc "$a")\""; done
resp=$(curl -s -m 310 -X POST -H 'Content-Type: application/json' --data-binary "{\"cmd\":\"$(esc "$cmd")\",\"args\":[$args],\"caller\":\"$PADDOCK_CONSOLE_ID\"}" "$api") || { echo "Gideon is not reachable." >&2; exit 2; }
# Windows' python3 is often only a Store stub, so Node (always present for agent CLIs) prints the answer when it can.
if command -v node >/dev/null 2>&1; then
  printf '%s' "$resp" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);if(r.ok){if(r.text)console.log(r.text)}else{console.error(r.error);process.exit(1)}})'
else
  printf '%s' "$resp" | python3 -c 'import json,sys; r=json.load(sys.stdin); print(r.get("text","")) if r.get("ok") else (print(r.get("error"),file=sys.stderr), sys.exit(1))'
fi
"#;

fn write_cli(app: &AppHandle, url: &str) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let bin = dir.join("bin");
    let _ = std::fs::create_dir_all(&bin);
    let _ = std::fs::write(dir.join("api.json"), serde_json::json!({ "url": url }).to_string());
    // `paddock` stays as an alias for the old name, so running agents and saved prompts keep working.
    for name in ["gideon", "paddock"] {
        let _ = std::fs::write(bin.join(format!("{name}.ps1")), CLI_PS1);
        let _ = std::fs::write(bin.join(format!("{name}.cmd")), CLI_CMD);
        let _ = std::fs::write(bin.join(name), CLI_SH);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755));
        }
    }
}

pub fn cli_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("bin"))
}

/// Process id -> parent id for every process on the machine.
#[cfg(windows)]
pub fn parent_map() -> HashMap<u32, u32> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
    let mut m = HashMap::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return m;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut e) != 0 {
            loop {
                m.insert(e.th32ProcessID, e.th32ParentProcessID);
                if Process32NextW(snap, &mut e) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
    }
    m
}
#[cfg(not(windows))]
pub fn parent_map() -> HashMap<u32, u32> {
    let out = std::process::Command::new("ps").args(["-A", "-o", "pid=", "-o", "ppid="]).output();
    let text = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    text.lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace().filter_map(|x| x.parse::<u32>().ok());
            Some((it.next()?, it.next()?))
        })
        .collect()
}

/// (pid, port) for every listening TCP socket.
pub fn listening() -> Vec<(u32, u16)> {
    let mut out = vec![];
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let o = std::process::Command::new("netstat").args(["-ano", "-p", "TCP"]).creation_flags(0x0800_0000).output();
        let text = o.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        for l in text.lines() {
            let f: Vec<&str> = l.split_whitespace().collect();
            // Proto, local, foreign, state, pid. A listening socket's foreign address is 0.0.0.0:0 / [::]:0
            // (checked instead of the state word, which Windows translates).
            if f.len() == 5 && f[0] == "TCP" && (f[2] == "0.0.0.0:0" || f[2] == "[::]:0") {
                if let (Some(port), Ok(pid)) = (f[1].rsplit(':').next().and_then(|p| p.parse().ok()), f[4].parse()) {
                    out.push((pid, port));
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let o = std::process::Command::new("lsof").args(["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]).output();
        let text = o.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        let mut pid = 0u32;
        for l in text.lines() {
            if let Some(p) = l.strip_prefix('p') {
                pid = p.parse().unwrap_or(0);
            } else if let Some(n) = l.strip_prefix('n') {
                if let Some(port) = n.rsplit(':').next().and_then(|p| p.parse().ok()) {
                    out.push((pid, port));
                }
            }
        }
    }
    out
}

/// Method, path, headers (names and values as sent; never logged) and body of one request.
type Request = (TcpStream, String, String, Vec<(String, String)>, Vec<u8>);
const MAX_HEAD: usize = 64 * 1024;

/// True when the first path segment is the launch token.
fn path_has_token(path: &str, token: &str) -> bool {
    path.trim_start_matches('/').split('/').next() == Some(token)
}

/// One header line, counted against the shared head budget; None when the budget runs out before the line ends.
fn head_line(r: &mut impl BufRead, used: &mut usize) -> Option<String> {
    let mut h = String::new();
    let n = r.by_ref().take((MAX_HEAD - *used) as u64).read_line(&mut h).ok()?;
    *used += n;
    (n > 0 && h.ends_with('\n')).then_some(h)
}

/// The body is read only when the path carries `token`; otherwise it stays empty and `serve` answers 404.
fn read_request(s: TcpStream, token: &str) -> Option<Request> {
    s.set_read_timeout(Some(std::time::Duration::from_secs(2))).ok()?;
    // The 2 s read timeout is per read: a peer trickling a byte at a time could hold this thread for the whole head.
    // Close the socket if the head (all pre-auth) is not in after 10 s.
    let head_done = Arc::new(AtomicBool::new(false));
    if let Ok(w) = s.try_clone() {
        let hd = head_done.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(10));
            if !hd.load(Ordering::SeqCst) { let _ = w.shutdown(std::net::Shutdown::Both); }
        });
    }
    let mut r = BufReader::new(s.try_clone().ok()?);
    let mut used = 0usize;
    let line = head_line(&mut r, &mut used)?;
    let method = line.split_whitespace().next()?.to_string();
    let path = line.split_whitespace().nth(1)?.to_string();
    let mut len = 0usize;
    let mut headers = vec![];
    loop {
        let h = head_line(&mut r, &mut used)?;
        if h == "\r\n" || h == "\n" {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().unwrap_or(0);
            }
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    head_done.store(true, Ordering::SeqCst);
    if !path_has_token(&path, token) { len = 0; }
    if len > 32 * 1024 * 1024 { return None; } // over the cap: refuse rather than forward a cut body (AEGIS)
    let mut body = vec![0u8; len]; // Claude Code's API calls in free mode carry the whole conversation
    r.read_exact(&mut body).ok()?;
    Some((s, method, path, headers, body))
}

/// Folders the user picked in this session through the Rust-side dialogs (`pick_folder`, `pick_save`). Nothing else fills it.
#[derive(Default)]
pub struct Granted(pub Mutex<HashSet<PathBuf>>);

/// boards.json parsed, or None when it is missing or unreadable.
fn state_json(app: &AppHandle) -> Option<serde_json::Value> {
    let path = app.path().app_data_dir().ok()?.join("boards.json");
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// Folders named by a boards.json document: each board's cwd and floor root, its consoles' own cwds, and settings.vaultPath.
fn roots_from_state(v: &serde_json::Value) -> Vec<PathBuf> {
    let mut out = vec![];
    let mut add = |x: &serde_json::Value| {
        if let Some(s) = x.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            out.push(PathBuf::from(s));
        }
    };
    for b in v["boards"].as_array().into_iter().flatten() {
        add(&b["cwd"]);
        add(&b["root"]);
        for n in b["nodes"].as_array().into_iter().flatten() {
            add(&n["cwd"]);
        }
    }
    add(&v["settings"]["vaultPath"]);
    out
}

/// Board folders and the vault as boards.json named them when Gideon started. Taken once, so a later `save_state`
/// from the webview cannot widen its own file scope; folders opened since then arrive through the Rust dialogs.
pub struct StartupRoots(pub Vec<PathBuf>);

pub fn startup_roots(app: &AppHandle) -> StartupRoots {
    let v = state_json(app);
    let mut roots = v.as_ref().map(roots_from_state).unwrap_or_default();
    let vault_set = v.as_ref().and_then(|v| v["settings"]["vaultPath"].as_str()).is_some_and(|s| !s.trim().is_empty());
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if !vault_set && !home.is_empty() {
        roots.push(Path::new(&home).join("Documents").join("Obsidian Vault")); // DEFAULT_SETTINGS.vaultPath
    }
    StartupRoots(roots)
}

/// Everything a webview file command may touch: board folders, the vault, Gideon's and the agent CLIs' own
/// folders, the temp dir, and the folders granted by dialogs this session. A vault path changed in Settings applies after a restart.
pub(crate) fn allowed_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = app.state::<StartupRoots>().0.clone();
    if let Ok(d) = app.path().app_data_dir() {
        roots.push(d);
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if !home.is_empty() {
        for d in [".paddock", ".claude", ".codex"] {
            roots.push(Path::new(&home).join(d));
        }
    }
    roots.push(std::env::temp_dir());
    roots.extend(app.state::<Granted>().0.lock_ok().iter().cloned());
    roots
}

fn check_path(app: &AppHandle, path: &str) -> Result<(), String> {
    scope::check(Path::new(path), &allowed_roots(app))
}

/// The planner URL as boards.json named it when Gideon started; http_post_json only reaches its host.
/// A planner URL changed in Settings applies after a restart, like the file roots.
pub struct StartupPlanner(pub String);

pub fn startup_planner(app: &AppHandle) -> StartupPlanner {
    let url = state_json(app)
        .and_then(|v| v.pointer("/settings/plannerUrl").and_then(|u| u.as_str().map(String::from)))
        .filter(|u| !u.trim().is_empty())
        .unwrap_or_else(|| "https://api.groq.com/openai/v1".into()); // DEFAULT_SETTINGS.plannerUrl
    StartupPlanner(url)
}

/// Creates `<location>/<folder>` for a new project and grants it. Silent only when the location is already an
/// allowed folder (the usual case: the remembered projects folder picked through Browse) and the new folder is empty;
/// otherwise the user confirms the full path in a Rust dialog, so the webview cannot grant itself a folder.
/// Returns false when that folder already had files (the caller opens it instead of seeding it).
#[tauri::command]
pub async fn new_project_dir(app: AppHandle, location: String, folder: String) -> Result<bool, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    if folder.is_empty() || folder == "." || folder == ".." || folder.contains(['/', '\\', ':']) {
        return Err(format!("invalid folder name: {folder}"));
    }
    let loc = Path::new(&location);
    if !loc.is_absolute() {
        return Err("Choose a full folder path for the location.".into());
    }
    let path = loc.join(&folder);
    let climbs = loc.components().any(|c| c == std::path::Component::ParentDir);
    if climbs || scope::has_stream(&path) || scope::is_denied(&path) || scope::is_denied(&scope::resolve(&path)) {
        return Err(format!("path outside Gideon's allowed folders: {}", path.display()));
    }
    // A folder that exists but can't be listed counts as not empty.
    let empty = match std::fs::read_dir(&path) {
        Ok(mut d) => d.next().is_none(),
        Err(_) => !path.exists(),
    };
    let known = check_path(&app, &location).is_ok();
    if !empty || !known {
        let text = if empty {
            format!("Create the project folder {}?", path.display())
        } else {
            format!("{} already exists and isn't empty. Open it as a project instead?", path.display())
        };
        let ok = app
            .dialog()
            .message(text)
            .title("New project")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show();
        if !ok {
            return Err("cancelled".into());
        }
    }
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    app.state::<Granted>().0.lock_ok().insert(path);
    Ok(empty)
}

/// Serves files from the allowed folders to iframes as `gdoc://localhost/<path>` (`http://gdoc.localhost/` on Windows),
/// with a UTF-8 charset and a `sandbox` CSP, so a page gets scripts but no app origin and no reach into other files.
/// Unlike srcdoc, these pages do not inherit the app's CSP, so agent documents keep their inline scripts and CDNs.
pub fn serve_doc(app: &AppHandle, uri_path: &str) -> tauri::http::Response<Vec<u8>> {
    let rel = percent_decode(uri_path.trim_start_matches('/'));
    let path = if cfg!(windows) { rel } else { format!("/{rel}") };
    // Sandboxed pages have an opaque origin, so their own fetches and module scripts need CORS. Only Graphify's
    // generated output allows it; placed documents stay unable to read any file.
    let graphify = scope::normalize(Path::new(&path)).to_string_lossy().to_lowercase().split('/').any(|c| c == "graphify-out");
    let resp = |status: u16, ctype: &str, body: Vec<u8>| {
        let mut r = tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", ctype)
            .header("Content-Security-Policy", "sandbox allow-scripts allow-popups")
            .header("X-Content-Type-Options", "nosniff");
        if graphify {
            r = r.header("Access-Control-Allow-Origin", "*");
        }
        r.body(body).unwrap()
    };
    if let Err(e) = check_path(app, &path) {
        return resp(403, "text/plain; charset=utf-8", e.into_bytes());
    }
    match std::fs::metadata(&path) {
        Ok(m) if m.is_file() && m.len() <= 50 * 1024 * 1024 => {}
        Ok(_) => return resp(404, "text/plain; charset=utf-8", b"not a file".to_vec()),
        Err(e) => return resp(404, "text/plain; charset=utf-8", e.to_string().into_bytes()),
    }
    let ext = Path::new(&path).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let ctype = match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "txt" | "md" | "csv" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    match std::fs::read(&path) {
        Ok(b) => resp(200, ctype, b),
        Err(e) => resp(404, "text/plain; charset=utf-8", e.to_string().into_bytes()),
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Only the MCP server lists of `~/.claude.json` (global and per project); account data stays in Rust.
fn claude_json_mcp(path: &str) -> Result<String, String> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let mut projects = serde_json::Map::new();
    for (k, p) in v["projects"].as_object().into_iter().flatten() {
        if let Some(m) = p.get("mcpServers") {
            projects.insert(k.clone(), serde_json::json!({ "mcpServers": m }));
        }
    }
    Ok(serde_json::json!({ "mcpServers": v.get("mcpServers").cloned().unwrap_or_default(), "projects": projects }).to_string())
}

/// `~/.claude.json` holds the user's MCP servers; it sits in home (not a root), so it gets a read-only exception.
fn is_claude_json(path: &str) -> bool {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    !home.is_empty() && scope::normalize(Path::new(path)) == scope::normalize(&Path::new(&home).join(".claude.json"))
}

/// Folder picker that runs in Rust: the webview cannot choose its own scope. The choice becomes an allowed root.
#[tauri::command]
pub async fn pick_folder(app: AppHandle, title: Option<String>) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = app.dialog().file();
    if let Some(t) = title {
        d = d.set_title(t);
    }
    let path = d.blocking_pick_folder()?.into_path().ok()?;
    app.state::<Granted>().0.lock_ok().insert(path.clone());
    Some(path.to_string_lossy().into_owned())
}

/// Save dialog that runs in Rust. `filter_name`/`extensions` narrow the file type; the chosen file (only) becomes writable.
#[tauri::command]
pub async fn pick_save(app: AppHandle, default_path: Option<String>, filter_name: Option<String>, extensions: Option<Vec<String>>) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = app.dialog().file();
    if let Some(p) = default_path.as_deref().filter(|p| !p.is_empty()) {
        let p = Path::new(p);
        if let Some(dir) = p.parent().filter(|d| d.is_dir()) {
            d = d.set_directory(dir);
        }
        if let Some(name) = p.file_name() {
            d = d.set_file_name(name.to_string_lossy());
        }
    }
    if let Some(exts) = extensions.as_ref().filter(|e| !e.is_empty()) {
        let exts: Vec<&str> = exts.iter().map(String::as_str).collect();
        d = d.add_filter(filter_name.unwrap_or_default(), &exts);
    }
    let path = d.blocking_save_file()?.into_path().ok()?;
    app.state::<Granted>().0.lock_ok().insert(path.clone());
    Some(path.to_string_lossy().into_owned())
}

fn app_subdir(app: &AppHandle, sub: &str) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join(sub);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[tauri::command]
pub fn app_dir(app: AppHandle, sub: String) -> Result<String, String> {
    if !scope::valid_sub(&sub) {
        return Err(format!("invalid folder name: {sub}"));
    }
    Ok(app_subdir(&app, &sub)?.to_string_lossy().into())
}

/// Writes a Claude Code settings file (loaded with `--settings`) whose hooks report this console's
/// state and session id. The user's own ~/.claude settings are never touched.
#[tauri::command]
pub fn claude_hook_settings(app: AppHandle, hooks: State<HookServer>, id: String) -> Result<String, String> {
    if !scope::valid_id(&id) {
        return Err(format!("invalid console id: {id}"));
    }
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let cmd = |ev: &str| {
        serde_json::json!([{ "matcher": "", "hooks": [{ "type": "command", "timeout": 5,
            "command": format!("{curl} -s -m 2 -X POST --data-binary @- http://127.0.0.1:{}/{}/{id}/{ev}", hooks.port, hooks.token) }] }])
    };
    let settings = serde_json::json!({ "hooks": {
        "SessionStart": cmd("start"),
        "UserPromptSubmit": cmd("working"),
        "PreToolUse": cmd("working"),
        "Notification": cmd("needs"),
        "Stop": cmd("done"),
        "SessionEnd": cmd("end"),
        // Sub-agents Claude spawns, so Gideon can draw them live under their orchestrator.
        "SubagentStart": cmd("sub-start"),
        "SubagentStop": cmd("sub-stop"),
    }});
    let path = app_subdir(&app, "hooks")?.join(format!("{id}.json"));
    std::fs::write(&path, settings.to_string()).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into())
}

/// URL a CLI's notify hook can POST to for this console (used for Codex's `notify`).
#[tauri::command]
pub fn hook_url(hooks: State<HookServer>, id: String, event: String) -> Result<String, String> {
    if !scope::valid_id(&id) || !scope::valid_id(&event) {
        return Err("invalid console id or event".into());
    }
    Ok(format!("http://127.0.0.1:{}/{}/{id}/{event}", hooks.port, hooks.token))
}

/// Variables child processes must not inherit: Claude Code's session markers (a nested session has no transcripts) and the NVIDIA key,
/// which only the Rust core uses (`gideon llm` goes through the core, not the console's environment).
pub fn drop_from_child_env(k: &str) -> bool {
    k == "CLAUDECODE" || k.starts_with("CLAUDE_CODE_") || k.eq_ignore_ascii_case("NVIDIA_API_KEY")
}

/// Commands we start are top-level sessions, even if Gideon was launched from inside Claude Code.
pub fn strip_claude_session_env(c: &mut std::process::Command) {
    c.env_remove("NVIDIA_API_KEY"); // unconditional: a key set after Gideon started is still not for children
    for (k, _) in std::env::vars() {
        if drop_from_child_env(&k) {
            c.env_remove(k);
        }
    }
}

#[derive(serde::Serialize)]
pub struct CmdOut {
    code: i32,
    stdout: String,
    stderr: String,
}

/// Runs a program to completion. `stdin` lets callers pass long prompts without shell quoting.
/// `timeout_secs`: kill the process tree after that long (the agy call; a JS-side timeout alone leaves the process running).
#[tauri::command]
pub async fn run_cmd(cwd: String, program: String, args: Vec<String>, stdin: Option<String>, timeout_secs: Option<u64>) -> Result<CmdOut, String> {
    use std::process::Stdio;
    let cli_text = args.last().filter(|_| program == "cmd.exe" || program == "sh").unwrap_or(&program).clone();
    let mut c = std::process::Command::new(program);
    c.args(args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    strip_claude_session_env(&mut c);
    c.envs(crate::freeproxy::env_for(&cli_text));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flash
    }
    let mut child = c.spawn().map_err(|e| e.to_string())?;
    let mut pipe = child.stdin.take().unwrap();
    let input = stdin.unwrap_or_default();
    let feeder = std::thread::spawn(move || {
        let _ = pipe.write_all(input.as_bytes());
    });
    let done = Arc::new(AtomicBool::new(false));
    if let Some(secs) = timeout_secs {
        let (pid, done) = (child.id(), done.clone());
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(secs));
            if !done.load(Ordering::SeqCst) { let _ = kill_tree(pid); }
        });
    }
    let o = child.wait_with_output();
    done.store(true, Ordering::SeqCst);
    let o = o.map_err(|e| e.to_string())?;
    let _ = feeder.join();
    Ok(CmdOut {
        code: o.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&o.stdout).into(),
        stderr: String::from_utf8_lossy(&o.stderr).into(),
    })
}

#[derive(serde::Serialize, Default)]
pub struct UsageRow {
    day: String,
    project: String,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
}

/// A folder the webview asks to scan: local only (a UNC path would open outbound SMB), no stream or secret paths (AEGIS).
/// Custom account folders (CLAUDE_CONFIG_DIR, CODEX_HOME) are legitimate, so unlike `usage_scan` this is not limited to the default.
fn is_disk_path(p: &Path) -> bool {
    use std::path::{Component, Prefix};
    if !cfg!(windows) {
        let s = p.to_string_lossy();
        return !s.starts_with("//");
    }
    // Both slashes are separators on Windows: `/\host\share` and `\/host/share` are UNC paths too. `\??\UNC` has no std prefix, so it fails the Prefix test.
    let s = p.to_string_lossy().replace('/', "\\");
    let p = Path::new(&s);
    p.has_root() && matches!(p.components().next(), Some(Component::Prefix(x)) if matches!(x.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
}

fn scan_dir_ok(p: &Path) -> bool {
    // The lexical drive test comes first: resolve() canonicalizes, which would already contact a UNC share.
    if !is_disk_path(p) || scope::has_stream(p) || scope::is_denied(p) {
        return false;
    }
    let r = scope::resolve(p); // a directory link to a UNC target resolves to a non-disk path
    is_disk_path(&r) && !scope::has_stream(&r) && !scope::is_denied(&r)
}

/// Locks that survive a poisoned mutex: one panicked thread must not make every later command panic.
pub trait LockOk<T> {
    fn lock_ok(&self) -> std::sync::MutexGuard<'_, T>;
}
impl<T> LockOk<T> for Mutex<T> {
    fn lock_ok(&self) -> std::sync::MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_symlink() {
            continue; // no links or junctions: a loop would recurse forever (AEGIS)
        }
        if ft.is_dir() {
            jsonl_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "jsonl") {
            out.push(p);
        }
    }
}

/// Token usage from Claude Code's local transcripts (<config dir>/projects/**/*.jsonl), per day and project.
/// `dirs` are config dirs; "" means the default ~/.claude. Nothing leaves the machine.
#[tauri::command]
pub async fn claude_usage(dirs: Vec<String>, since: String) -> Vec<UsageRow> {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    let mut roots = vec![];
    for d in dirs {
        if !d.is_empty() && !scan_dir_ok(Path::new(&d)) {
            continue;
        }
        roots.push(if d.is_empty() { Path::new(&home).join(".claude") } else { PathBuf::from(d) }.join("projects"));
    }
    // Off the async worker: a cold scan reads transcripts for a while. Transcripts untouched since `since` are skipped and parsed ones are cached by (size, mtime).
    tauri::async_runtime::spawn_blocking(move || {
        static CACHES: Mutex<Option<HashMap<String, gideon_core::claudeusage::Cache>>> = Mutex::new(None);
        let key = roots.iter().map(|r| r.to_string_lossy().into_owned()).collect::<Vec<_>>().join("|");
        let mut g = CACHES.lock().unwrap_or_else(|e| e.into_inner());
        let cache = g.get_or_insert_with(HashMap::new).entry(key).or_default();
        gideon_core::claudeusage::scan_cached(&roots, &since, cache).into_iter()
            .map(|r| UsageRow { day: r.day, project: r.project, input: r.input, output: r.output, cache_read: r.cache_read, cache_write: r.cache_write })
            .collect()
    }).await.unwrap_or_default()
}

// ---------- usage page: Claude Code transcripts as numbers only (no message text leaves the parser) ----------
#[derive(Clone, Default, serde::Serialize)]
pub struct ClaudeRow {
    pub(crate) at: u64,
    pub(crate) model: String,
    pub(crate) input: u64,
    pub(crate) output: u64,
    pub(crate) cache_read: u64,
    pub(crate) cache_write_5m: u64,
    pub(crate) cache_write_1h: u64,
}

/// RFC3339 ("2026-11-07T12:34:56.789Z", or with +hh:mm) to unix ms. None when it does not parse.
fn parse_ts_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    let d = |i: usize, n: usize| -> Option<i64> { s.get(i..i + n)?.parse::<i64>().ok() };
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !(b[10] == b'T' || b[10] == b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (y, m, day, h, mi, sec) = (d(0, 4)?, d(5, 2)?, d(8, 2)?, d(11, 2)?, d(14, 2)?, d(17, 2)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&day) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    let mut i = 19;
    let mut ms = 0i64;
    if b.get(i) == Some(&b'.') {
        let digits: String = s[i + 1..].chars().take_while(|c| c.is_ascii_digit()).collect();
        ms = format!("{:0<3}", digits).get(..3)?.parse().ok()?;
        i += 1 + digits.len();
    }
    let off = match b.get(i) {
        Some(b'+') | Some(b'-') => {
            let sign = if b[i] == b'+' { 1 } else { -1 };
            sign * (d(i + 1, 2)? * 60 + d(i + 4, 2).unwrap_or(0))
        }
        _ => 0,
    };
    // days from civil (Howard Hinnant)
    let (yy, mm) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * mm + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let secs = days * 86400 + h * 3600 + mi * 60 + sec - off * 60;
    u64::try_from(secs * 1000 + ms).ok()
}

/// One transcript line to (dedupe key, row). Unknown shapes give None, never a panic.
fn parse_usage_line(line: &str) -> Option<(Option<String>, ClaudeRow)> {
    if !line.contains("\"usage\"") {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    let u = &v["message"]["usage"];
    if !u.is_object() {
        return None;
    }
    let at = parse_ts_ms(v["timestamp"].as_str()?)?;
    let n = |x: &serde_json::Value| x.as_u64().unwrap_or(0);
    let total_w = n(&u["cache_creation_input_tokens"]);
    let cc = &u["cache_creation"];
    let (w5, w1) = if cc.is_object() { (n(&cc["ephemeral_5m_input_tokens"]), n(&cc["ephemeral_1h_input_tokens"])) } else { (total_w, 0) };
    let (id, rid) = (v["message"]["id"].as_str().unwrap_or(""), v["requestId"].as_str().unwrap_or(""));
    let key = (!id.is_empty() || !rid.is_empty()).then(|| format!("{id}:{rid}"));
    let model: String = v["message"]["model"].as_str().unwrap_or("").chars().take(100).collect();
    Some((key, ClaudeRow { at, model, input: n(&u["input_tokens"]), output: n(&u["output_tokens"]), cache_read: n(&u["cache_read_input_tokens"]), cache_write_5m: w5, cache_write_1h: w1 }))
}

type ParsedFile = Vec<(Option<String>, ClaudeRow)>;
// Per-file parse cache keyed by path; valid while (size, mtime) match. Numbers only.
static USAGE_CACHE: Mutex<Option<HashMap<PathBuf, (u64, std::time::SystemTime, ParsedFile)>>> = Mutex::new(None);

fn scan_projects(root: &Path, since_ms: u64) -> Vec<ClaudeRow> {
    let mut files = vec![];
    jsonl_files(root, &mut files);
    let mut metas: Vec<(PathBuf, u64, std::time::SystemTime)> = files.into_iter().filter_map(|f| {
        let m = std::fs::metadata(&f).ok()?;
        let mt = m.modified().ok()?;
        let ms = mt.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        (ms >= since_ms).then_some((f, m.len(), mt))
    }).collect();
    metas.sort_by(|a, b| b.2.cmp(&a.2)); // newest first: the caps drop the oldest
    let mut guard = USAGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    cache.retain(|p, _| metas.iter().any(|m| &m.0 == p)); // drop deleted or aged-out files
    let (mut seen, mut rows, mut bytes) = (HashSet::new(), Vec::<ClaudeRow>::new(), 0u64);
    for (path, size, mt) in metas {
        bytes += size;
        if bytes > 2 << 30 {
            break;
        }
        if cache.get(&path).is_none_or(|c| c.0 != size || c.1 != mt) {
            let parsed: ParsedFile = std::fs::File::open(&path).map(|f| BufReader::new(f).lines().map_while(Result::ok).filter_map(|l| parse_usage_line(&l)).collect()).unwrap_or_default();
            cache.insert(path.clone(), (size, mt, parsed));
        }
        for (key, row) in &cache[&path].2 {
            if row.at >= since_ms && key.as_ref().is_none_or(|k| seen.insert(k.clone())) {
                rows.push(row.clone());
            }
        }
    }
    rows.sort_by(|a, b| b.at.cmp(&a.at));
    rows.truncate(200_000);
    rows
}

/// Claude Code usage rows since `since_ms` from <config dir or ~/.claude>/projects (subagents included). Numbers and model ids only.
#[tauri::command]
pub async fn usage_scan(since_ms: u64, config_dir: String) -> Result<Vec<ClaudeRow>, String> {
    // Only the default ~/.claude: a caller-chosen folder (e.g. a UNC path) would open outbound SMB (AEGIS).
    if !config_dir.is_empty() {
        return Err("Only the default Claude folder can be scanned.".into());
    }
    let base = Path::new(&home_dir()).join(".claude");
    if scope::has_stream(&base) || scope::is_denied(&base) || scope::is_denied(&scope::resolve(&base)) || !base.is_dir() {
        return Err("Claude config folder is missing or not allowed.".into());
    }
    let root = base.join("projects");
    tauri::async_runtime::spawn_blocking(move || scan_projects(&root, since_ms)).await.map_err(|e| e.to_string())
}

/// The last 2 MB of llm-usage.jsonl (a cut first line is dropped). parseUsageLog reads it.
#[tauri::command]
pub fn usage_llm_log(app: AppHandle) -> String {
    use std::io::{Seek, SeekFrom};
    let Some(mut f) = usage_log(&app).and_then(|p| std::fs::File::open(p).ok()) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let cut = len > 2 << 20;
    if cut && f.seek(SeekFrom::Start(len - (2 << 20))).is_err() {
        return String::new();
    }
    let mut buf = vec![];
    let _ = f.read_to_end(&mut buf);
    let s = String::from_utf8_lossy(&buf).into_owned();
    if cut { s.split_once('\n').map(|x| x.1.to_string()).unwrap_or_default() } else { s }
}

/// Only these providers may write rows through usage_log_write.
fn usage_provider(p: &str) -> Option<&'static str> {
    match p { "ollama" => Some("ollama"), "antigravity" => Some("antigravity"), _ => None }
}

/// One direct Ollama or Antigravity call (router.ts ollama(), antigravity()). Model id and numbers only, never prompt or reply text.
#[tauri::command]
pub fn usage_log_write(app: AppHandle, provider: String, model: String, ok: bool, ms: u64, prompt_tokens: u64, completion_tokens: u64) {
    let Some(provider) = usage_provider(&provider) else { return };
    let model: String = model.chars().filter(|c| !c.is_control()).take(100).collect();
    let t0 = std::time::Instant::now().checked_sub(std::time::Duration::from_millis(ms.min(86_400_000))).unwrap_or_else(std::time::Instant::now);
    log_llm(&app, provider, &model, ok, t0, &serde_json::json!({ "prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens }));
}

const SKIP: [&str; 6] = [".git", "node_modules", "target", "dist", ".next", "__pycache__"];

#[derive(serde::Serialize)]
pub struct Entry {
    name: String,
    path: String,
    dir: bool,
}

/// One folder level for the code tree: folders first, then files, both by name.
#[tauri::command]
pub fn list_dir(app: AppHandle, path: String) -> Result<Vec<Entry>, String> {
    check_path(&app, &path)?;
    let mut v: Vec<Entry> = std::fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let dir = e.file_type().ok()?.is_dir();
            (!(dir && SKIP.contains(&name.as_str()))).then(|| Entry { path: e.path().to_string_lossy().into(), name, dir })
        })
        .collect();
    v.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(v)
}

/// Every file under `root` with extension `ext` ("*" for all), as paths relative to root.
#[tauri::command]
pub fn list_files(app: AppHandle, root: String, ext: String) -> Vec<String> {
    list_files_in(&allowed_roots(&app), &root, &ext)
}

/// `list_files` against explicit roots (shared with the memory commands).
pub(crate) fn list_files_in(roots: &[PathBuf], root: &str, ext: &str) -> Vec<String> {
    if scope::check(Path::new(root), roots).is_err() {
        return vec![];
    }
    fn walk(dir: &Path, root: &Path, ext: &str, out: &mut Vec<String>) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() {
                continue; // no links or junctions: they could leave the root or loop (AEGIS)
            }
            if ft.is_dir() {
                // Hidden folders (.claude, .omc, …) hold tool state, not the project's notes.
                if !name.starts_with('.') && !SKIP.contains(&name.as_str()) && out.len() < 5000 {
                    walk(&p, root, ext, out);
                }
            } else if ext == "*" || p.extension().is_some_and(|x| x.eq_ignore_ascii_case(ext)) {
                out.push(p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/"));
            }
        }
    }
    let mut out = vec![];
    walk(Path::new(root), Path::new(root), ext, &mut out);
    out.sort();
    out
}

#[tauri::command]
pub fn read_text(app: AppHandle, path: String) -> Result<String, String> {
    read_text_in(&allowed_roots(&app), &path)
}

/// `read_text` against explicit roots (shared with the memory commands).
pub(crate) fn read_text_in(roots: &[PathBuf], path: &str) -> Result<String, String> {
    if is_claude_json(path) {
        return claude_json_mcp(path);
    }
    scope::check(Path::new(path), roots)?;
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > 2 * 1024 * 1024 {
        return Err("File is larger than 2 MB".into());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    if bytes.iter().take(8000).any(|&b| b == 0) {
        return Err("Binary file".into());
    }
    Ok(String::from_utf8_lossy(&bytes).into())
}

#[tauri::command]
pub fn write_file(app: AppHandle, path: String, text: Option<String>, bytes: Option<Vec<u8>>) -> Result<(), String> {
    write_file_in(&allowed_roots(&app), &path, bytes.unwrap_or_else(|| text.unwrap_or_default().into_bytes()))
}

/// `write_file` against explicit roots (shared with the memory commands).
pub(crate) fn write_file_in(roots: &[PathBuf], path: &str, data: Vec<u8>) -> Result<(), String> {
    scope::check(Path::new(path), roots)?;
    if let Some(dir) = Path::new(path).parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, data).map_err(|e| e.to_string())
}

/// Codex writes its plan's rate limits into its session logs; return the newest `rate_limits` object.
#[tauri::command]
pub async fn codex_usage(home: String) -> Option<serde_json::Value> {
    let home = if home.is_empty() {
        let h = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).ok()?;
        Path::new(&h).join(".codex")
    } else if scan_dir_ok(Path::new(&home)) {
        PathBuf::from(home)
    } else {
        return None;
    };
    let mut files = vec![];
    jsonl_files(&home.join("sessions"), &mut files);
    files.sort_by_key(|f| std::fs::metadata(f).and_then(|m| m.modified()).ok());
    for f in files.iter().rev().take(5) {
        let Ok(text) = std::fs::read_to_string(f) else { continue }; // one unreadable log must not hide the others
        for line in text.lines().rev().filter(|l| l.contains("rate_limits")) {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
            let rl = v.pointer("/payload/rate_limits").or_else(|| v.pointer("/payload/info/rate_limits")).or_else(|| v.get("rate_limits"));
            if let Some(rl) = rl.filter(|r| r.is_object()) {
                return Some(rl.clone());
            }
        }
    }
    None
}

/// POST JSON to an OpenAI-compatible endpoint from Rust, so the webview's CORS rules don't apply.
#[tauri::command]
pub async fn http_post_json(app: AppHandle, url: String, key: String, body: String, timeout_secs: Option<u64>) -> Result<String, String> {
    if !scope::post_url_allowed(&url, &app.state::<StartupPlanner>().0) {
        return Err("URL not allowed: only local Ollama (localhost:11434) or the planner URL's https host".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        // No redirects: an allowed host must not be able to bounce the request (and the API key) elsewhere.
        let agent = ureq::AgentBuilder::new().redirects(0).build();
        let mut req = agent.post(&url).set("Content-Type", "application/json").timeout(std::time::Duration::from_secs(timeout_secs.unwrap_or(60)));
        if !key.is_empty() {
            req = req.set("Authorization", &format!("Bearer {key}"));
        }
        match req.send_string(&body) {
            Ok(r) => r.into_string().map_err(|e| e.to_string()),
            Err(ureq::Error::Status(code, r)) => Err(format!("{code}: {}", r.into_string().unwrap_or_default())),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// NVIDIA Build free endpoints. The key comes from the NVIDIA_API_KEY environment variable and never leaves the Rust core.
/// Calls share one budget of 35 a minute (NVIDIA's free tier is ~40/min per key), a 429 is retried once after Retry-After,
/// and every call is recorded (model, status, time, token usage) in <app data>/llm-usage.jsonl.
static NV_CALLS: Mutex<std::collections::VecDeque<std::time::Instant>> = Mutex::new(std::collections::VecDeque::new());

pub fn nvidia_api_key() -> Option<String> {
    std::env::var("NVIDIA_API_KEY").ok().map(|k| k.trim().to_string()).filter(|k| !k.is_empty())
}

#[tauri::command]
pub fn nvidia_key() -> bool {
    nvidia_api_key().is_some()
}

#[tauri::command]
pub async fn nvidia_post(app: AppHandle, path: String, body: Option<String>, timeout_secs: Option<u64>) -> Result<String, String> {
    if path != "models" && path != "chat/completions" {
        return Err("Only models and chat/completions are allowed.".into());
    }
    let key = nvidia_api_key().ok_or("NVIDIA_API_KEY is not set for Gideon.")?;
    let log = usage_log(&app);
    tauri::async_runtime::spawn_blocking(move || nv_blocking(log, key, path, body, timeout_secs)).await.map_err(|e| e.to_string())?
}

pub fn usage_log(app: &AppHandle) -> Option<PathBuf> {
    app_subdir(app, "").ok().map(|d| d.join("llm-usage.jsonl"))
}

fn log_line(log: Option<PathBuf>, provider: &str, model: &str, ok: bool, t0: std::time::Instant, usage: &serde_json::Value) {
    let Some(log) = log else { return };
    let line = serde_json::json!({ "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
        "provider": provider, "model": model, "ok": ok, "ms": t0.elapsed().as_millis() as u64, "usage": usage });
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log) { let _ = writeln!(f, "{line}"); }
}

pub fn log_llm(app: &AppHandle, provider: &str, model: &str, ok: bool, t0: std::time::Instant, usage: &serde_json::Value) {
    log_line(usage_log(app), provider, model, ok, t0, usage);
}

/// One NVIDIA call on the shared budget. NVIDIA's free tier also rejects bursts well under the per-minute budget (seen with 33k-token prompts, 2026-10-31), so a 429 backs off up to 75 s.
pub fn nv_blocking(log: Option<PathBuf>, key: String, path: String, body: Option<String>, timeout_secs: Option<u64>) -> Result<String, String> {
    let url = format!("https://integrate.api.nvidia.com/v1/{path}");
    let model = body.as_deref().and_then(|b| serde_json::from_str::<serde_json::Value>(b).ok())
        .and_then(|v| v["model"].as_str().map(String::from)).unwrap_or_default();
    let t0 = std::time::Instant::now();
    let mut out = Err(String::new());
    for attempt in 0..5 {
        loop {
            let mut q = NV_CALLS.lock_ok();
            while q.front().is_some_and(|t| t.elapsed().as_secs() >= 60) { q.pop_front(); }
            if q.len() < 35 { q.push_back(std::time::Instant::now()); break; }
            let wait = std::time::Duration::from_secs(60).saturating_sub(q.front().unwrap().elapsed());
            drop(q);
            std::thread::sleep(wait.max(std::time::Duration::from_millis(200)));
        }
        let timeout = std::time::Duration::from_secs(timeout_secs.unwrap_or(120));
        let auth = format!("Bearer {key}");
        let res = match &body {
            Some(b) => ureq::post(&url).set("Content-Type", "application/json").set("Authorization", &auth).timeout(timeout).send_string(b),
            None => ureq::get(&url).set("Authorization", &auth).timeout(timeout).call(),
        };
        out = match res {
            Ok(r) => r.into_string().map_err(|e| e.to_string()),
            Err(ureq::Error::Status(429, r)) if attempt < 4 => {
                let secs = r.header("Retry-After").and_then(|s| s.parse::<u64>().ok()).unwrap_or(5 << attempt).min(60);
                std::thread::sleep(std::time::Duration::from_secs(secs));
                continue;
            }
            Err(ureq::Error::Status(code, r)) => Err(format!("NVIDIA {code}: {}", r.into_string().unwrap_or_default().chars().take(400).collect::<String>())),
            Err(e) => Err(e.to_string()),
        };
        break;
    }
    let out = out.map_err(|e| e.replace(&key, "[key]"));
    if !model.is_empty() {
        let usage = out.as_ref().ok().and_then(|r| serde_json::from_str::<serde_json::Value>(r).ok()).map(|v| v["usage"].clone()).unwrap_or_default();
        log_line(log, "nvidia", &model, out.is_ok(), t0, &usage);
    }
    out
}

#[tauri::command]
pub fn open_devtools(window: tauri::WebviewWindow) {
    window.open_devtools();
}

#[derive(Clone, serde::Serialize)]
struct StreamChunk {
    id: String,
    chunk: String,
}
#[derive(Clone, serde::Serialize)]
struct StreamDone {
    id: String,
    code: i32,
    stderr: String,
}

/// Process ids of running `run_stream` children, by stream id, so `stream_kill` can stop them.
static STREAM_PIDS: std::sync::LazyLock<Mutex<HashMap<String, u32>>> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// Stops a stream's process and everything it started (claude runs under cmd.exe, hence /T).
#[tauri::command]
pub fn stream_kill(id: String) -> Result<(), String> {
    kill_tree(*STREAM_PIDS.lock_ok().get(&id).ok_or("Not running")?)
}

fn kill_tree(pid: u32) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).creation_flags(0x0800_0000).output().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    std::process::Command::new("kill").args(["-9", &pid.to_string()]).output().map(|_| ()).map_err(|e| e.to_string())
}

/// Like run_cmd, but streams stdout as `stream-out` events (for live previews) and ends with `stream-done`.
#[tauri::command]
pub fn run_stream(app: AppHandle, id: String, cwd: String, program: String, args: Vec<String>, stdin: String) -> Result<(), String> {
    use std::process::Stdio;
    let cli_text = args.last().filter(|_| program == "cmd.exe" || program == "sh").unwrap_or(&program).clone();
    let mut c = std::process::Command::new(program);
    c.args(args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    strip_claude_session_env(&mut c);
    c.envs(crate::freeproxy::env_for(&cli_text));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let mut child = c.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();
    STREAM_PIDS.lock_ok().insert(id.clone(), pid);
    let mut pipe = child.stdin.take().unwrap();
    std::thread::spawn(move || {
        let _ = pipe.write_all(stdin.as_bytes());
    });
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let err_text = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = err.read_to_string(&mut s);
        s
    });
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut pending: Vec<u8> = vec![];
        while let Ok(n) = out.read(&mut buf) {
            if n == 0 {
                break;
            }
            pending.extend_from_slice(&buf[..n]);
            // Only emit whole UTF-8 characters; keep a split one for the next read.
            let cut = match std::str::from_utf8(&pending) {
                Ok(_) => pending.len(),
                Err(e) => e.valid_up_to(),
            };
            let chunk = String::from_utf8_lossy(&pending[..cut]).into_owned();
            pending.drain(..cut);
            let _ = app.emit("stream-out", StreamChunk { id: id.clone(), chunk });
        }
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(-1);
        let mut pids = STREAM_PIDS.lock_ok();
        if pids.get(&id) == Some(&pid) {
            pids.remove(&id); // a newer stream may have reused this id
        }
        drop(pids);
        let stderr = err_text.join().unwrap_or_default();
        let _ = app.emit("stream-done", StreamDone { id, code, stderr });
    });
    Ok(())
}

#[derive(serde::Serialize, Default, Clone)]
pub struct ModelTokens {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
}

#[derive(serde::Serialize)]
pub struct TranscriptTokens {
    file: String,
    by_model: HashMap<String, ModelTokens>,
}

/// Tokens per model in one Claude Code transcript (each API response counted once).
fn transcript_tokens(path: &Path) -> HashMap<String, ModelTokens> {
    let mut by: HashMap<String, ModelTokens> = HashMap::new();
    let mut seen = HashSet::new();
    let Ok(text) = std::fs::read_to_string(path) else { return by };
    for line in text.lines().filter(|l| l.contains("\"usage\"")) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let u = &v["message"]["usage"];
        if !u.is_object() {
            continue;
        }
        let key = format!("{}:{}", v["message"]["id"].as_str().unwrap_or(""), v["requestId"].as_str().unwrap_or(""));
        if key != ":" && !seen.insert(key) {
            continue;
        }
        let model = v["message"]["model"].as_str().unwrap_or("unknown").to_string();
        let n = |k: &str| u[k].as_u64().unwrap_or(0);
        let e = by.entry(model).or_default();
        e.input += n("input_tokens");
        e.output += n("output_tokens");
        e.cache_read += n("cache_read_input_tokens");
        e.cache_write += n("cache_creation_input_tokens");
    }
    by
}

/// A mission's token use: the orchestrator's own transcript plus every sub-agent transcript under it.
/// Looks in ~/.claude/projects/*/<session>.jsonl and its <session>/subagents/ folder.
#[tauri::command]
pub async fn mission_tokens(session_id: String, config_dir: String) -> Vec<TranscriptTokens> {
    if !is_uuid(&session_id) || (!config_dir.is_empty() && !scan_dir_ok(Path::new(&config_dir))) {
        return vec![]; // a session id with `..` or a separator would climb out of projects/
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    let root = if config_dir.is_empty() { Path::new(&home).join(".claude") } else { PathBuf::from(config_dir) }.join("projects");
    let mut out = vec![];
    for proj in std::fs::read_dir(&root).into_iter().flatten().flatten() {
        let main = proj.path().join(format!("{session_id}.jsonl"));
        if !main.is_file() {
            continue;
        }
        out.push(TranscriptTokens { file: "orchestrator".into(), by_model: transcript_tokens(&main) });
        let mut subs = vec![];
        jsonl_files(&proj.path().join(&session_id), &mut subs);
        for f in subs {
            let name = f.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            out.push(TranscriptTokens { file: name, by_model: transcript_tokens(&f) });
        }
        break;
    }
    out
}

#[derive(serde::Serialize)]
pub struct DayTokens {
    day: String,
    input: u64,
    output: u64,
}

/// Codex tokens per day: each session log carries a running `total_token_usage`; the last one is the session's total.
#[tauri::command]
pub async fn codex_tokens(home: String, since: String) -> Vec<DayTokens> {
    let home = if home.is_empty() {
        let h = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
        Path::new(&h).join(".codex")
    } else if scan_dir_ok(Path::new(&home)) {
        PathBuf::from(home)
    } else {
        return vec![];
    };
    let mut files = vec![];
    jsonl_files(&home.join("sessions"), &mut files);
    let mut per: HashMap<String, (u64, u64)> = HashMap::new();
    for f in files {
        let Ok(text) = std::fs::read_to_string(&f) else { continue };
        let Some(line) = text.lines().rev().find(|l| l.contains("total_token_usage")) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let day = v["timestamp"].as_str().unwrap_or("").get(..10).unwrap_or("").to_string();
        let u = v.pointer("/payload/info/total_token_usage").or_else(|| v.pointer("/info/total_token_usage"));
        let Some(u) = u else { continue };
        if day < since {
            continue;
        }
        let e = per.entry(day).or_default();
        e.0 += u["input_tokens"].as_u64().unwrap_or(0);
        e.1 += u["output_tokens"].as_u64().unwrap_or(0);
    }
    per.into_iter().map(|(day, (input, output))| DayTokens { day, input, output }).collect()
}

// ---------- Claude Code sessions (the Code tab) ----------

/// Claude Code's folder name for a project: cwd with every non-alphanumeric character replaced by '-'.
fn claude_slug(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

fn claude_proj_dir(cwd: &str) -> PathBuf {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    Path::new(&home).join(".claude").join("projects").join(claude_slug(cwd))
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36 && s.char_indices().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() })
}

/// Text the harness injects in the user role, not something the person typed.
fn injected_text(t: &str) -> bool {
    let t = t.trim_start();
    ["<system-reminder", "<relay", "<wake", "<command-", "<local-command"].iter().any(|p| t.starts_with(p))
}

/// The readable text of a message line: a string, or its text blocks (tool results and thinking are left out).
fn msg_text(v: &serde_json::Value) -> String {
    let c = &v["message"]["content"];
    if let Some(s) = c.as_str() {
        return s.to_string();
    }
    c.as_array().map(|a| a.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n")).unwrap_or_default()
}

const MAX_LINE: usize = 2_000_000;

/// Calls `f` with every line of a file as text, skipping lines over 2 MB. `f` returns false to stop.
fn each_line(path: &Path, mut f: impl FnMut(&str) -> bool) {
    let Ok(file) = std::fs::File::open(path) else { return };
    let mut r = BufReader::new(file);
    let mut buf = vec![];
    loop {
        buf.clear();
        if r.read_until(b'\n', &mut buf).unwrap_or(0) == 0 {
            break;
        }
        if buf.len() > MAX_LINE {
            continue;
        }
        if !f(&String::from_utf8_lossy(&buf)) {
            break;
        }
    }
}

/// The coordinator's note inside a `<relay>` message, which is how project-thread sessions begin.
fn relay_note(t: &str) -> Option<String> {
    let t = t.trim_start();
    if !t.starts_with("<relay") {
        return None;
    }
    let s = t.find("<note>")? + "<note>".len();
    let e = t[s..].find("</note>")? + s;
    Some(t[s..e].trim().to_string()).filter(|n| !n.is_empty())
}

fn is_msg_line(l: &str) -> bool {
    (l.contains("\"type\":\"user\"") || l.contains("\"type\":\"assistant\"")) && !l.contains("\"isSidechain\":true")
}

#[derive(serde::Serialize)]
pub struct ClaudeSession {
    id: String,
    title: String,
    size: u64,
    modified_ms: u64,
    messages_hint: u32,
}

/// Past Claude Code sessions of a project, newest first (max 300). The title is read from the first 512 KB of each file.
#[tauri::command]
pub async fn claude_sessions(cwd: String) -> Vec<ClaudeSession> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut files: Vec<(PathBuf, u64, u64)> = std::fs::read_dir(claude_proj_dir(&cwd))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "jsonl"))
            .filter_map(|e| {
                let m = e.metadata().ok()?;
                let ms = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
                Some((e.path(), m.len(), ms))
            })
            .collect();
        files.sort_by(|a, b| b.2.cmp(&a.2));
        let mut out = vec![];
        for (path, size, modified_ms) in files.into_iter().take(300) {
            let Some(id) = path.file_stem().map(|s| s.to_string_lossy().into_owned()).filter(|s| is_uuid(s)) else { continue };
            let Ok(file) = std::fs::File::open(&path) else { continue };
            let mut head = vec![];
            let _ = file.take(512 * 1024).read_to_end(&mut head);
            let (mut first, mut ai, mut custom, mut n) = (String::new(), String::new(), String::new(), 0u32);
            for l in String::from_utf8_lossy(&head).lines() {
                let msg = is_msg_line(l);
                if !msg && !l.contains("-title\"") {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<serde_json::Value>(l) else { continue };
                match v["type"].as_str() {
                    Some("ai-title") => ai = v["aiTitle"].as_str().unwrap_or("").to_string(),
                    Some("custom-title") => custom = v["customTitle"].as_str().unwrap_or("").to_string(),
                    Some("user") if msg => {
                        n += 1;
                        if first.is_empty() {
                            let t = msg_text(&v);
                            if v["isMeta"] != true && !t.trim().is_empty() && !injected_text(&t) {
                                first = t;
                            } else if let Some(n) = relay_note(&t) {
                                first = n; // a session started from a project thread (stored as meta): its brief is the best title there is
                            }
                        }
                    }
                    Some("assistant") if msg => n += 1,
                    _ => {}
                }
            }
            if n == 0 {
                continue;
            }
            let pick = [custom, ai, first].into_iter().find(|t| !t.trim().is_empty()).unwrap_or_default();
            let title: String = pick.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
            out.push(ClaudeSession { id, title: if title.is_empty() { "(untitled)".into() } else { title }, size, modified_ms, messages_hint: n });
        }
        out
    })
    .await
    .unwrap_or_default()
}

/// The last `limit` user and assistant lines of one session, raw (sub-agent lines left out).
#[tauri::command]
pub async fn claude_session_messages(cwd: String, id: String, limit: usize) -> Result<Vec<String>, String> {
    if !is_uuid(&id) {
        return Err("Bad session id".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut keep = std::collections::VecDeque::new();
        each_line(&claude_proj_dir(&cwd).join(format!("{id}.jsonl")), |l| {
            if is_msg_line(l) {
                if keep.len() >= limit.max(1) {
                    keep.pop_front();
                }
                keep.push_back(l.trim_end().to_string());
            }
            true
        });
        keep.into_iter().collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct SessionHit {
    id: String,
    snippet: String,
}

/// Sessions of a project whose messages contain `query` (case-insensitive), one hit per session, max 50.
#[tauri::command]
pub async fn claude_session_search(cwd: String, query: String) -> Vec<SessionHit> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return vec![];
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut files: Vec<(PathBuf, std::time::SystemTime)> = std::fs::read_dir(claude_proj_dir(&cwd))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "jsonl"))
            .map(|e| (e.path(), e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH)))
            .collect();
        files.sort_by(|a, b| b.1.cmp(&a.1));
        let mut out = vec![];
        for (path, _) in files {
            let Some(id) = path.file_stem().map(|s| s.to_string_lossy().into_owned()).filter(|s| is_uuid(s)) else { continue };
            let mut snippet = None;
            each_line(&path, |l| {
                if !is_msg_line(l) {
                    return true;
                }
                let Ok(v) = serde_json::from_str::<serde_json::Value>(l) else { return true };
                let text = msg_text(&v);
                if injected_text(&text) {
                    return true;
                }
                let low = text.to_lowercase();
                if let Some(at) = low.find(&q) {
                    let ci = low[..at].chars().count();
                    let s: String = text.chars().skip(ci.saturating_sub(50)).take(140).collect();
                    snippet = Some(s.split_whitespace().collect::<Vec<_>>().join(" "));
                    return false;
                }
                true
            });
            if let Some(snippet) = snippet {
                out.push(SessionHit { id, snippet });
                if out.len() >= 50 {
                    break;
                }
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod claude_session_tests {
    use super::*;
    #[test]
    fn relay_note_is_the_title() {
        assert_eq!(relay_note("<relay from=\"c\">
 <note>
  Fix the build
 </note>
</relay>").as_deref(), Some("Fix the build"));
        assert_eq!(relay_note("plain text <note>x</note>"), None);
        assert_eq!(relay_note("<relay><note>  </note></relay>"), None);
    }
    #[test]
    fn slug_and_uuid() {
        assert_eq!(claude_slug("C:\\Users\\m.ahmed\\gideon"), "C--Users-m-ahmed-gideon");
        assert!(is_uuid("2abfef75-1406-43d4-851c-d10c4a402260"));
        for bad in ["", "../../etc/passwd", "2abfef75-1406-43d4-851c-d10c4a40226", "2abfef75_1406-43d4-851c-d10c4a402260", "2abfef75-1406-43d4-851c-d10c4a40226g"] {
            assert!(!is_uuid(bad), "{bad}");
        }
        assert!(injected_text("  <relay from=\"x\">") && !injected_text("fix the <relay> bug"));
    }
}

#[cfg(test)]
mod usage_tests {
    use super::*;
    fn line(id: &str, rid: &str, ts: &str, extra: &str) -> String {
        format!(r#"{{"timestamp":"{ts}","requestId":"{rid}","message":{{"id":"{id}","model":"claude-opus-5-5","content":"SECRET TEXT","usage":{{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":2,"cache_creation_input_tokens":7{extra}}}}}}}"#)
    }
    #[test]
    fn usage_provider_whitelist() {
        assert_eq!(usage_provider("ollama"), Some("ollama"));
        assert_eq!(usage_provider("antigravity"), Some("antigravity"));
        for bad in ["", "nvidia", "claude", "Ollama", "ollama ", "x
ollama"] { assert_eq!(usage_provider(bad), None, "{bad:?}"); }
    }
    #[test]
    fn timestamps() {
        assert_eq!(parse_ts_ms("1970-01-01T00:00:01.5Z"), Some(1500));
        assert_eq!(parse_ts_ms("2026-11-07T00:00:00Z"), Some(1_794_009_600_000));
        assert_eq!(parse_ts_ms("2026-11-07T01:00:00+01:00"), Some(1_794_009_600_000));
        assert_eq!(parse_ts_ms("garbage"), None);
    }
    #[test]
    fn line_parse_splits_cache_writes() {
        let (_, r) = parse_usage_line(&line("m", "r", "2026-11-07T00:00:00Z", r#","cache_creation":{"ephemeral_5m_input_tokens":3,"ephemeral_1h_input_tokens":4}"#)).unwrap();
        assert_eq!((r.cache_write_5m, r.cache_write_1h, r.input, r.output, r.cache_read), (3, 4, 10, 5, 2));
        let (_, r) = parse_usage_line(&line("m", "r", "2026-11-07T00:00:00Z", "")).unwrap();
        assert_eq!((r.cache_write_5m, r.cache_write_1h), (7, 0));
        assert!(parse_usage_line("{not json \"usage\"").is_none());
        assert!(parse_usage_line(&line("m", "r", "bad", "")).is_none());
    }
    #[test]
    fn scan_dedupes_subagents_mtime_and_cache() {
        let root = std::env::temp_dir().join(format!("gideon-usage-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("p/sess/subagents")).unwrap();
        let a = [line("m1", "r1", "2026-11-07T10:00:00Z", ""), "garbage \"usage\"".into(), line("", "", "2026-11-07T10:01:00Z", ""), line("", "", "2026-11-07T10:02:00Z", "")].join("\n");
        std::fs::write(root.join("p/s.jsonl"), a).unwrap();
        std::fs::write(root.join("p/sess/subagents/a.jsonl"), line("m1", "r1", "2026-11-07T10:00:00Z", "")).unwrap(); // same message in a second file
        let cold = scan_projects(&root, 0);
        assert_eq!(cold.len(), 3, "m1 counted once, two id-less lines kept");
        let warm = scan_projects(&root, 0);
        assert_eq!(cold.iter().map(|r| r.at).collect::<Vec<_>>(), warm.iter().map(|r| r.at).collect::<Vec<_>>());
        assert_eq!(scan_projects(&root, 1_794_045_630_000).len(), 2, "since filters rows");
        assert!(scan_projects(&root, u64::MAX / 2).is_empty(), "mtime filter skips every file");
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod hardening_tests {
    use super::*;

    #[test]
    fn scan_dir_refuses_unc_streams_and_secrets() {
        for bad in [r"\\evil\share", "//evil/share", r"/\host\share", r"\/host/share", r"\??\UNC\host\share", r"\\?\UNC\host\share",
            r"C:\x\.codex\auth.json", r"C:\x:stream", r"C:\Users\a\.ssh", "C:foo", r"relative\dir", ""] {
            assert!(!scan_dir_ok(Path::new(bad)), "{bad}");
        }
        for good in [r"C:\Users\a\.claude-work", r"C:\Users\x", r"\\?\C:\Users\x", "C:/Users/x"] {
            assert!(!cfg!(windows) || scan_dir_ok(Path::new(good)), "{good}");
        }
    }

    #[test]
    fn children_do_not_inherit_the_nvidia_key() {
        assert!(drop_from_child_env("NVIDIA_API_KEY") && drop_from_child_env("nvidia_api_key") && drop_from_child_env("CLAUDECODE"));
        assert!(!drop_from_child_env("PATH") && !drop_from_child_env("NVIDIA_VISIBLE_DEVICES"));
    }

    #[test]
    fn token_is_the_first_path_segment() {
        assert!(path_has_token("/abc/free/v1/messages", "abc"));
        assert!(!path_has_token("/abcd/api", "abc") && !path_has_token("/", "abc"));
    }

    /// Sends `raw` to read_request over loopback and returns its answer (the sender stays open, so a wrong read would block until the 2 s timeout).
    fn through(raw: Vec<u8>, token: &str) -> Option<Request> {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut c = TcpStream::connect(l.local_addr().unwrap()).unwrap();
        let (s, _) = l.accept().unwrap();
        std::thread::spawn(move || { let _ = c.write_all(&raw); std::thread::sleep(std::time::Duration::from_secs(3)); });
        read_request(s, token)
    }

    #[test]
    fn header_is_capped_and_body_waits_for_the_token() {
        assert!(through(format!("GET /t/x HTTP/1.1\r\nX: {}\r\n\r\n", "a".repeat(70_000)).into_bytes(), "t").is_none());
        let ok = through(b"POST /t/api HTTP/1.1\r\nContent-Length: 2\r\n\r\nhi".to_vec(), "t").unwrap();
        assert_eq!(ok.4, b"hi");
        // wrong token + a promised 30 MiB body: nothing is read or allocated, the caller gets an empty body (and 404s)
        let bad = through(b"POST /nope/api HTTP/1.1\r\nContent-Length: 31457280\r\n\r\n".to_vec(), "t").unwrap();
        assert!(bad.4.is_empty());
    }
}
