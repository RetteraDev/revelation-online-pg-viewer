use revonline_core::pg::PgArchive;
use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    let mut args = env::args().skip(1);
    let pg_path = args.next().expect("pg path");
    let file_path = args.next().expect("file path inside pg");
    let out_path = PathBuf::from(args.next().expect("out path"));
    let mut archive = PgArchive::open(&pg_path).expect("open pg");
    let bytes = archive.read_file(&file_path).expect("read file");
    if let Some(parent) = out_path.parent() { fs::create_dir_all(parent).unwrap(); }
    fs::write(&out_path, &bytes).expect("write");
    println!("wrote {} bytes to {}", bytes.len(), out_path.display());
}
