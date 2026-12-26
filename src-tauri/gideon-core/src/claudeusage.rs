//! Claude Code token usage per day and project, from `<config>/projects/**/*.jsonl` (numbers only).
//! `legacy_scan` is the original algorithm (kept as the benchmark baseline and parity oracle).
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UsageRow { pub day: String, pub project: String, pub input: u64, pub output: u64, pub cache_read: u64, pub cache_write: u64 }

/// Every `.jsonl` under `dir`; links are skipped (a loop would recurse forever).
pub fn jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_symlink() { continue; }
        if ft.is_dir() { jsonl_files(&p, out); } else if p.extension().is_some_and(|x| x == "jsonl") { out.push(p); }
    }
}

/// The original algorithm: read and JSON-parse every transcript on every call.
pub fn legacy_scan(roots: &[PathBuf], since: &str) -> Vec<UsageRow> {
    let mut files = vec![];
    for root in roots {
        let mut found = vec![];
        jsonl_files(root, &mut found);
        files.extend(found.into_iter().map(|f| (root.clone(), f)));
    }
    let mut seen = HashSet::new();
    let mut agg: HashMap<(String, String), UsageRow> = HashMap::new();
    for (root, f) in files {
        let project = f.strip_prefix(&root).ok().and_then(|r| r.components().next())
            .map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
        let Ok(file) = std::fs::File::open(&f) else { continue };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if !line.contains("\"usage\"") { continue; }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            let day = v["timestamp"].as_str().unwrap_or("").get(..10).unwrap_or("").to_string();
            let u = &v["message"]["usage"];
            if day.as_str() < since || !u.is_object() { continue; }
            let key = format!("{}:{}", v["message"]["id"].as_str().unwrap_or(""), v["requestId"].as_str().unwrap_or(""));
            if key != ":" && !seen.insert(key) { continue; }
            let n = |k: &str| u[k].as_u64().unwrap_or(0);
            let row = agg.entry((day.clone(), project.clone())).or_insert_with(|| UsageRow { day, project: project.clone(), ..Default::default() });
            row.input += n("input_tokens");
            row.output += n("output_tokens");
            row.cache_read += n("cache_read_input_tokens");
            row.cache_write += n("cache_creation_input_tokens");
        }
    }
    agg.into_values().collect()
}

/// Days since 1970-01-01 for a `YYYY-MM-DD` string. None when it does not parse.
fn day_number(s: &str) -> Option<i64> {
    let (y, m, d) = (s.get(0..4)?.parse::<i64>().ok()?, s.get(5..7)?.parse::<i64>().ok()?, s.get(8..10)?.parse::<i64>().ok()?);
    let (yy, mm) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * mm + 2) / 5 + d - 1;
    Some(era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468)
}

/// True when a transcript last written before `since` (minus one day of clock-skew slack) cannot hold a line on or after it:
/// a line is stamped before the write that stores it.
fn too_old(mtime: std::time::SystemTime, since_day: Option<i64>) -> bool {
    let Some(sd) = since_day else { return false };
    let Ok(d) = mtime.duration_since(std::time::UNIX_EPOCH) else { return false };
    ((d.as_secs() / 86_400) as i64) < sd - 1
}

/// Same rows as `legacy_scan`, without opening files that cannot contain a line in the window.
pub fn scan(roots: &[PathBuf], since: &str) -> Vec<UsageRow> {
    let since_day = day_number(since);
    let mut files = vec![];
    for root in roots {
        let mut found = vec![];
        jsonl_files(root, &mut found);
        files.extend(found.into_iter().map(|f| (root.clone(), f)));
    }
    let mut seen = HashSet::new();
    let mut agg: HashMap<(String, String), UsageRow> = HashMap::new();
    for (root, f) in files {
        if std::fs::metadata(&f).and_then(|m| m.modified()).is_ok_and(|mt| too_old(mt, since_day)) { continue; }
        let project = f.strip_prefix(&root).ok().and_then(|r| r.components().next())
            .map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
        let Ok(file) = std::fs::File::open(&f) else { continue };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if !line.contains("\"usage\"") { continue; }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            let day = v["timestamp"].as_str().unwrap_or("").get(..10).unwrap_or("").to_string();
            let u = &v["message"]["usage"];
            if day.as_str() < since || !u.is_object() { continue; }
            let key = format!("{}:{}", v["message"]["id"].as_str().unwrap_or(""), v["requestId"].as_str().unwrap_or(""));
            if key != ":" && !seen.insert(key) { continue; }
            let n = |k: &str| u[k].as_u64().unwrap_or(0);
            let row = agg.entry((day.clone(), project.clone())).or_insert_with(|| UsageRow { day, project: project.clone(), ..Default::default() });
            row.input += n("input_tokens");
            row.output += n("output_tokens");
            row.cache_read += n("cache_read_input_tokens");
            row.cache_write += n("cache_creation_input_tokens");
        }
    }
    agg.into_values().collect()
}

// ---- typed parse and per-file cache -----------------------------------------------------------------------------------
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use std::time::SystemTime;

#[derive(Deserialize)]
struct Msg { id: Option<Value>, usage: Option<Value> }
#[derive(Deserialize)]
struct Line { timestamp: Option<Value>, #[serde(rename = "requestId")] request_id: Option<Value>, message: Option<Msg> }

/// One usage line, numbers only. `key` is the dedupe key (None when the line has neither message id nor request id).
#[derive(Clone, Debug)]
pub struct Entry { day: String, key: Option<String>, input: u64, output: u64, cache_read: u64, cache_write: u64 }

fn parse_line(line: &str) -> Option<Entry> {
    let l: Line = serde_json::from_str(line).ok()?;
    let day = l.timestamp.as_ref().and_then(|t| t.as_str()).unwrap_or("").get(..10).unwrap_or("").to_string();
    let m = l.message;
    let u = m.as_ref().and_then(|m| m.usage.as_ref()).filter(|u| u.is_object())?;
    let s = |v: Option<&Value>| v.and_then(|x| x.as_str()).unwrap_or("").to_string();
    let key = format!("{}:{}", s(m.as_ref().and_then(|m| m.id.as_ref())), s(l.request_id.as_ref()));
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    Some(Entry { day, key: (key != ":").then_some(key), input: n("input_tokens"), output: n("output_tokens"), cache_read: n("cache_read_input_tokens"), cache_write: n("cache_creation_input_tokens") })
}

/// Usage lines of one transcript. Stops at the first unreadable line, like the original `lines().map_while(Result::ok)`.
fn parse_file(path: &Path) -> Vec<Entry> {
    let Ok(file) = std::fs::File::open(path) else { return vec![] };
    let mut r = BufReader::with_capacity(1 << 17, file);
    let (mut buf, mut out) = (String::new(), vec![]);
    loop {
        buf.clear();
        if !matches!(r.read_line(&mut buf), Ok(n) if n > 0) { break; }
        if buf.contains("\"usage\"") && let Some(e) = parse_line(buf.trim_end_matches(['\n', '\r'])) { out.push(e); }
    }
    out
}

/// Parsed transcripts keyed by path, valid while (size, mtime) match.
#[derive(Default)]
pub struct Cache(HashMap<PathBuf, (u64, SystemTime, Arc<Vec<Entry>>)>);

fn project_of(root: &Path, f: &Path) -> String {
    f.strip_prefix(root).ok().and_then(|r| r.components().next()).map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default()
}

/// `.jsonl` files with size and mtime, taken from the directory listing itself (no second stat per file on Windows).
fn jsonl_meta(dir: &Path, out: &mut Vec<(PathBuf, u64, SystemTime)>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_symlink() { continue; }
        let p = e.path();
        if ft.is_dir() { jsonl_meta(&p, out); }
        else if p.extension().is_some_and(|x| x == "jsonl") && let Ok(m) = e.metadata() && let Ok(mt) = m.modified() { out.push((p, m.len(), mt)); }
    }
}

fn aggregate(files: &[(String, Arc<Vec<Entry>>)], since: &str) -> Vec<UsageRow> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut agg: HashMap<(String, String), UsageRow> = HashMap::new();
    for (project, entries) in files {
        for e in entries.iter() {
            if e.day.as_str() < since { continue; }
            if let Some(k) = &e.key && !seen.insert(k.as_str()) { continue; }
            let row = agg.entry((e.day.clone(), project.clone())).or_insert_with(|| UsageRow { day: e.day.clone(), project: project.clone(), ..Default::default() });
            row.input += e.input; row.output += e.output; row.cache_read += e.cache_read; row.cache_write += e.cache_write;
        }
    }
    agg.into_values().collect()
}

/// Typed parse, no cache: the same rows as `legacy_scan`.
pub fn scan_typed(roots: &[PathBuf], since: &str) -> Vec<UsageRow> {
    let since_day = day_number(since);
    let mut files = vec![];
    for root in roots {
        let mut found = vec![];
        jsonl_files(root, &mut found);
        for f in found {
            if std::fs::metadata(&f).and_then(|m| m.modified()).is_ok_and(|mt| too_old(mt, since_day)) { continue; }
            files.push((project_of(root, &f), Arc::new(parse_file(&f))));
        }
    }
    aggregate(&files, since)
}

/// Typed parse, directory-listing metadata and the per-file cache: a transcript is parsed again only when its size or mtime changed.
pub fn scan_cached(roots: &[PathBuf], since: &str, cache: &mut Cache) -> Vec<UsageRow> {
    let since_day = day_number(since);
    let mut files = vec![];
    let mut live = HashSet::new();
    for root in roots {
        let mut found = vec![];
        jsonl_meta(root, &mut found);
        for (f, len, mt) in found {
            live.insert(f.clone());
            if too_old(mt, since_day) { continue; }
            if !cache.0.get(&f).is_some_and(|c| c.0 == len && c.1 == mt) { cache.0.insert(f.clone(), (len, mt, Arc::new(parse_file(&f)))); }
            files.push((project_of(root, &f), cache.0[&f].2.clone()));
        }
    }
    cache.0.retain(|p, _| live.contains(p));
    aggregate(&files, since)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn line(id: &str, day: &str, i: u64) -> String { format!("{{\"timestamp\":\"{day}T10:00:00Z\",\"requestId\":\"r{id}\",\"message\":{{\"id\":\"m{id}\",\"usage\":{{\"input_tokens\":{i},\"output_tokens\":2,\"cache_read_input_tokens\":3,\"cache_creation_input_tokens\":4}}}}}}\n") }
    fn tmp(name: &str) -> PathBuf { let d = std::env::temp_dir().join(format!("gideon-cu-{name}-{}", std::process::id())); let _ = std::fs::remove_dir_all(&d); std::fs::create_dir_all(&d).unwrap(); d }
    fn sorted(mut v: Vec<UsageRow>) -> Vec<UsageRow> { v.sort_by(|a, b| (&a.day, &a.project).cmp(&(&b.day, &b.project))); v }

    #[test]
    fn all_variants_match_legacy_with_dupes_garbage_and_old_days() {
        let d = tmp("parity");
        std::fs::create_dir_all(d.join("projA/sub")).unwrap(); std::fs::create_dir_all(d.join("projB")).unwrap();
        let a = format!("{}{}not json \"usage\"\n{{\"usage\":1}}\n{}", line("1", "2026-12-24", 10), line("2", "2026-12-20", 99), line("3", "2026-12-25", 5));
        std::fs::write(d.join("projA/s1.jsonl"), a).unwrap();
        std::fs::write(d.join("projA/sub/s2.jsonl"), line("1", "2026-12-24", 10) + &line("4", "2026-12-25", 7)).unwrap(); // m1 duplicated across files
        std::fs::write(d.join("projB/s3.jsonl"), "{\"timestamp\":\"2026-12-25T01:00:00Z\",\"message\":{\"usage\":{\"input_tokens\":8}}}\n").unwrap(); // no ids: never deduped
        let roots = [d.clone()];
        let want = sorted(legacy_scan(&roots, "2026-12-24"));
        assert_eq!(want.iter().map(|r| r.input).sum::<u64>(), 10 + 5 + 7 + 8);
        assert_eq!(sorted(scan(&roots, "2026-12-24")), want);
        assert_eq!(sorted(scan_typed(&roots, "2026-12-24")), want);
        let mut c = Cache::default();
        assert_eq!(sorted(scan_cached(&roots, "2026-12-24", &mut c)), want);
        assert_eq!(sorted(scan_cached(&roots, "2026-12-24", &mut c)), want); // warm
        assert_eq!(sorted(scan_cached(&roots, "2026-12-20", &mut c)), sorted(legacy_scan(&roots, "2026-12-20"))); // other window, same cache
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn cache_reparses_a_grown_file() {
        let d = tmp("grow");
        std::fs::create_dir_all(d.join("p")).unwrap();
        let f = d.join("p/s.jsonl");
        std::fs::write(&f, line("1", "2026-12-25", 1)).unwrap();
        let roots = [d.clone()]; let mut c = Cache::default();
        assert_eq!(scan_cached(&roots, "2026-12-25", &mut c)[0].input, 1);
        std::fs::write(&f, line("1", "2026-12-25", 1) + &line("2", "2026-12-25", 5)).unwrap();
        assert_eq!(scan_cached(&roots, "2026-12-25", &mut c)[0].input, 6);
        std::fs::remove_file(&f).unwrap();
        assert!(scan_cached(&roots, "2026-12-25", &mut c).is_empty() && c.0.is_empty());
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn day_number_and_too_old() {
        assert_eq!(day_number("1970-01-02"), Some(1));
        assert_eq!(day_number("2026-12-25"), Some(20812));
        let t = |days: u64| SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(days * 86_400);
        assert!(too_old(t(20810), Some(20812)));
        assert!(!too_old(t(20812), Some(20812))); // one day of slack
        assert!(!too_old(t(1), None));
    }
}
