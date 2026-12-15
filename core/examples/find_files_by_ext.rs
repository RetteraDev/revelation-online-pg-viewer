use revonline_core::pg::PgArchive;
use std::env;

fn main() {
    let mut args = env::args().skip(1);
    let pg_path = args.next().expect("pg path");
    let ext_filter = args.next().unwrap_or_else(|| "primitives".to_string()).to_lowercase();
    let limit: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(20);
    let mut archive = PgArchive::open(&pg_path).expect("open pg");
    let mut stack: Vec<String> = vec![String::new()];
    let mut n = 0usize;
    while let Some(dir) = stack.pop() {
        let entries = match archive.list_dir(&dir) {
            Ok(v) => v,
            Err(_) => continue,
        };
        for e in entries {
            if e.is_dir { stack.push(e.path); continue; }
            if e.extension.to_lowercase() == ext_filter {
                println!("{}\t{} bytes", e.path, e.size);
                n += 1;
                if n >= limit { return; }
            }
        }
    }
    eprintln!("found={}", n);
}
