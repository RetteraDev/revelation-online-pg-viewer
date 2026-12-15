use std::path::PathBuf;
use std::fs;
use revonline_core::pg::PgArchive;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // usage: pg_resolve <res_dir> <resource_path> <out_path>
    if args.len() < 4 {
        eprintln!("usage: pg_resolve <res_dir> <resource_path> <out_path>");
        std::process::exit(2);
    }
    let res_dir = PathBuf::from(&args[1]);
    let res_path = args[2].replace('/', "\\");
    let out = PathBuf::from(&args[3]);

    let mut pgs: Vec<PathBuf> = fs::read_dir(&res_dir).unwrap()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()).map(|s| s.eq_ignore_ascii_case("pg")).unwrap_or(false))
        .collect();
    pgs.sort();

    for pgp in pgs {
        let mut a = match PgArchive::open(&pgp) { Ok(v)=>v, Err(_)=>continue };
        match a.read_file(&res_path) {
            Ok(bytes) => {
                if let Some(parent)=out.parent(){ fs::create_dir_all(parent).ok(); }
                fs::write(&out, &bytes).unwrap();
                println!("FOUND {} in {} ({} bytes)", res_path, pgp.display(), bytes.len());
                return;
            }
            Err(_) => {}
        }
    }
    eprintln!("NOT FOUND {}", res_path);
    std::process::exit(1);
}
