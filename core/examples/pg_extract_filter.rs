use revonline_core::pg::PgArchive;
use std::path::PathBuf;

fn walk(a: &mut PgArchive, dir: &str, out: &mut Vec<String>) {
    let mut entries = match a.list_dir(dir) { Ok(v) => v, Err(_) => return };
    entries.sort_by(|x, y| x.path.cmp(&y.path));
    for e in entries {
        if e.is_dir { walk(a, &e.path, out); } else { out.push(e.path); }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // usage: pg_extract_filter <.pg> <out_dir> <prefix1> [prefix2...]
    let pg = PathBuf::from(&args[1]);
    let out_dir = PathBuf::from(&args[2]);
    let filters: Vec<String> = args[3..].iter().map(|s| s.replace('/', "\\").to_lowercase()).collect();
    let mut a = PgArchive::open(&pg).expect("open pg");
    let mut files = Vec::new();
    walk(&mut a, "", &mut files);
    let mut count = 0usize;
    for p in files {
        let lower = p.to_lowercase();
        if filters.iter().any(|f| lower.starts_with(f)) {
            if let Ok(bytes) = a.read_file(&p) {
                let dest = out_dir.join(p.replace('\\', "/"));
                if let Some(parent) = dest.parent() { std::fs::create_dir_all(parent).ok(); }
                std::fs::write(dest, &bytes).unwrap();
                count += 1;
            }
        }
    }
    println!("extracted {count} files to {}", out_dir.display());
}
