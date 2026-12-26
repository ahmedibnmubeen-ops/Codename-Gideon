# Runtime bottlenecks, ranked (2026-12-25, measured on this machine)

Data set: `~/.claude/projects`, 782 transcripts, 1.6 GB. Benchmark: `src-tauri/gideon-core/examples/bench_usage.rs` (release build, median of 5-7 runs, warm OS cache).
Flame graph: `claude-usage-before.svg` (phase profile with timers; sampled profilers were not used).

| # | Bottleneck | Cost | Status |
|---|---|---|---|
| 1 | `claude_usage` reads and parses all 1.6 GB of transcripts on every call (every 60 s from `updatePills`, and on each Usage page refresh), on an async worker thread | 8,865 ms per call | FIXED, see below |
| 2 | `updateBranch`: `git status -sb` per project every 15 s | 316 ms per project per tick (process spawn) | OPEN |
| 3 | `updatePorts`: `netstat -ano` every 8 s | 249 ms per tick (process spawn) | OPEN |
| 4 | `renderControl` every 2 s, `refreshShell` every 3 s, 700 ms status loop | not measured | NOT RUN |
| 5 | Bundle: 47 MB of ONNX wasm in dist (voice), 2.1 MB kokoro chunk | startup not measured | NOT RUN |

## Fix log for #1 (before and after, same data, rows identical to the old code)

| Step | 1-day window | 14-day window (frozen copy) |
|---|---|---|
| Before (`legacy_scan`) | 8,865 ms | 4,572 ms |
| Fix 1: skip transcripts last written before the window | 887 ms (10.0x) | 4,308 ms (1.1x) |
| Fix 2: typed parse instead of full `serde_json::Value` | 550 ms (13.6x) | 1,404 ms (3.3x) |
| Fix 3: per-file cache by (size, mtime) + metadata from the directory listing, cold | 265 ms | 1,424 ms |
| Fix 3, warm (every call after the first) | 164 ms (45x) | 28 ms (165x) |
| Also: `spawn_blocking` so the scan no longer holds an async worker | not timed | |

Parity: unit tests compare all variants with the old code (duplicates across files, garbage lines, no-id lines, windows, file growth, deletion). A live-directory run showed a mismatch only because this session's own transcript grew between runs; on a frozen copy parity is true.
Not run: a full `cargo build` of `src-tauri` (extras.rs edit compiles only inside the Tauri crate), the app itself.

## Fix log for #2 and #3 (src/main.ts, polling)

Both costs are process spawns (about 250 to 900 ms each on this machine, noisy), so the win is spawns avoided, not a faster spawn.

| Poll | Before | After |
|---|---|---|
| `updateBranch` (git status) | 1 spawn per project every 15 s = 240/h/project, even with the window hidden | `.git/HEAD` read (0.4 ms) on 3 of 4 ticks; git on a HEAD change or every 60 s = 60/h/project; 0 when the window is hidden; `-uno --no-optional-locks` so it no longer fights the user's own git for the index lock |
| `updatePorts` (netstat) | 1 spawn every 8 s = 450/h, always | 0 when the window is hidden or no console runs |

Checks: `tsc --noEmit` clean; 490 JS tests pass. App behaviour NOT RUN (no build or launch). Worktree repos (a `.git` file, not a folder) fall back to git on every tick.
