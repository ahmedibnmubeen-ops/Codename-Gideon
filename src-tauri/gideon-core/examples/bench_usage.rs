//! Benchmark: cargo run --release --example bench_usage -- <projects dir> <since YYYY-MM-DD> [runs]
use gideon_core::claudeusage::*;
use std::path::PathBuf;
use std::time::Instant;
fn sorted(mut v: Vec<UsageRow>) -> Vec<UsageRow> { v.sort_by(|a, b| (&a.day, &a.project).cmp(&(&b.day, &b.project))); v }
fn med(mut v: Vec<f64>) -> f64 { v.sort_by(|a, b| a.partial_cmp(b).unwrap()); v[v.len() / 2] }
fn time<F: FnMut() -> Vec<UsageRow>>(runs: usize, mut f: F) -> (f64, Vec<UsageRow>) {
    let (mut ts, mut last) = (vec![], vec![]);
    for _ in 0..runs { let t = Instant::now(); last = f(); ts.push(t.elapsed().as_secs_f64() * 1e3); }
    (med(ts), sorted(last))
}
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let roots = [PathBuf::from(&a[1])]; let since = &a[2]; let runs: usize = a.get(3).and_then(|x| x.parse().ok()).unwrap_or(5);
    let (lm, lr) = time(runs, || legacy_scan(&roots, since));
    println!("legacy   median {lm:>8.1} ms  ({} rows)", lr.len());
    let (nm, nr) = time(runs, || scan(&roots, since));
    println!("scan     median {nm:>8.1} ms  ({} rows)  parity={}  speedup {:.1}x", nr.len(), nr == lr, lm / nm);
    let (tm, tr) = time(runs, || scan_typed(&roots, since));
    println!("typed    median {tm:>8.1} ms  parity={}  speedup {:.1}x", tr == lr, lm / tm);
    let mut c = Cache::default();
    let t = Instant::now(); let cr = sorted(scan_cached(&roots, since, &mut c)); println!("cached   cold   {:>8.1} ms  parity={}", t.elapsed().as_secs_f64() * 1e3, cr == lr);
    let (wm, wr) = time(runs, || scan_cached(&roots, since, &mut c));
    println!("cached   warm   {wm:>8.1} ms  parity={}  speedup {:.1}x", wr == lr, lm / wm);
}
