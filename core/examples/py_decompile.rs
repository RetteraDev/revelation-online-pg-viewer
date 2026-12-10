use std::env;
use std::fs;
use revonline_core::py27::decompile;

fn main() {
    let mut args = env::args().skip(1);
    let path = args.next().expect("укажи путь к .o/.pyo");
    let data = fs::read(&path).expect("не удалось прочитать файл");
    match decompile::decompile_bytes(&data) {
        Ok(out) => {
            println!("# clean={}", out.clean);
            println!("{}", out.source);
        }
        Err(e) => {
            eprintln!("ERROR: {e}");
            std::process::exit(1);
        }
    }
}
