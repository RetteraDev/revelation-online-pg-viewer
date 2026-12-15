use std::path::PathBuf;
use revonline_core::pg::PgArchive;

fn main() {
    let mut args = std::env::args().skip(1);
    let pg = PathBuf::from(args.next().expect("usage: pg_extract <archive.pg> <out_dir>"));
    let out = PathBuf::from(args.next().expect("usage: pg_extract <archive.pg> <out_dir>"));
    let mut a = PgArchive::open(&pg).expect("open pg");
    let report = a.extract_all(&out).expect("extract");
    println!("files={} dirs={} errors={}", report.files, report.dirs, report.errors);
}
