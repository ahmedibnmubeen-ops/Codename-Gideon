//! Phase profile of the legacy scan, written as collapsed stacks (flamegraph.pl format): cargo run --release --example profile_usage -- <dir> <since>
use std::io::{BufRead, BufReader};
use std::time::{Duration, Instant};
use std::path::PathBuf;
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let root = PathBuf::from(&a[1]); let since = a[2].as_str();
    let mut d = [Duration::ZERO; 6]; // walk, open, readline, contains, json parse, aggregate
    let t = Instant::now(); let mut files = vec![]; gideon_core::claudeusage::jsonl_files(&root, &mut files); d[0] = t.elapsed();
    let (mut bytes, mut lines, mut cand) = (0u64, 0u64, 0u64);
    for f in &files {
        let t = Instant::now(); let Ok(file) = std::fs::File::open(f) else { continue }; d[1] += t.elapsed();
        let mut r = BufReader::with_capacity(1 << 16, file);
        let mut buf = String::new();
        loop {
            let t = Instant::now(); buf.clear(); let n = r.read_line(&mut buf); d[2] += t.elapsed();
            match n { Ok(0) | Err(_) => break, Ok(n) => { bytes += n as u64; lines += 1; } }
            let t = Instant::now(); let hit = buf.contains("\"usage\""); d[3] += t.elapsed();
            if !hit { continue; }
            cand += 1;
            let t = Instant::now(); let v = serde_json::from_str::<serde_json::Value>(&buf); d[4] += t.elapsed();
            let t = Instant::now(); if let Ok(v) = v { let _ = (v["timestamp"].as_str().unwrap_or("").get(..10).unwrap_or("") >= since, v["message"]["usage"].is_object()); } d[5] += t.elapsed();
        }
    }
    let names = ["walk_dirs", "open_files", "read_lines_from_disk", "substring_filter_usage", "serde_json_parse_full_line", "aggregate"];
    for (n, x) in names.iter().zip(d) { println!("claude_usage;scan_all_transcripts;{n} {}", x.as_micros()); }
    eprintln!("{} files, {:.0} MB, {lines} lines, {cand} parsed", files.len(), bytes as f64 / 1e6);
}
