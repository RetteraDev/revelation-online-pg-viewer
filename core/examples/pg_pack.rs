use std::path::PathBuf;
use revonline_core::pg::PgArchive;

fn main() {
    let mut args = std::env::args().skip(1);
    let input_dir = PathBuf::from(args.next().expect("usage: pg_pack <input_dir> <out.pg>"));
    let out_pg = PathBuf::from(args.next().expect("usage: pg_pack <input_dir> <out.pg>"));
    let report = revonline_core::pg::pack_dir(&input_dir, &out_pg).expect("pack");
    println!("dirs={} files={} out={}", report.dirs, report.files, out_pg.display());
    // quick sanity check
    let mut a = PgArchive::open(&out_pg).expect("open packed");
    println!("packed_entries={}", a.entry_count());
}
