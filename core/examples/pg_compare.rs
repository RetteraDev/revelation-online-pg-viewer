use std::fs;

fn main() {
    let mut args = std::env::args().skip(1);
    let a = args.next().expect("usage: pg_compare <a> <b>");
    let b = args.next().expect("usage: pg_compare <a> <b>");
    let ba = fs::read(&a).expect("read a");
    let bb = fs::read(&b).expect("read b");
    println!("size_a={}", ba.len());
    println!("size_b={}", bb.len());
    if ba == bb {
        println!("IDENTICAL");
        return;
    }
    let min = ba.len().min(bb.len());
    let mut first = None;
    let mut diffs = 0usize;
    for i in 0..min {
        if ba[i] != bb[i] { diffs += 1; if first.is_none() { first = Some(i); } }
    }
    if ba.len() != bb.len() { diffs += ba.len().abs_diff(bb.len()); }
    println!("DIFFERENT");
    println!("first_diff_offset={}", first.map(|v| v.to_string()).unwrap_or_else(|| "after-common-prefix".into()));
    println!("diff_bytes={}", diffs);
}
