use std::path::PathBuf;
use revonline_core::pg::{self, PgArchive};
fn main(){
    let raw = std::fs::read(std::env::args().nth(1).unwrap()).unwrap();
    // compress
    // need access to lz4_modified_compress - it's private. So test via pack of single file.
    let tmp = std::env::temp_dir().join("opencode_pg_one");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();
    std::fs::write(tmp.join("test.bin"), &raw).unwrap();
    let outpg = tmp.join("t.pg");
    pg::pack_dir(&tmp, &outpg).unwrap();
    let mut a = PgArchive::open(&outpg).unwrap();
    let got = a.read_file("test.bin").unwrap();
    println!("raw={} got={} ok={}", raw.len(), got.len(), raw==got);
}
