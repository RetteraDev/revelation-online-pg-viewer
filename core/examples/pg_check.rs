use std::path::PathBuf;
use revonline_core::pg::PgArchive;
fn walk(a: &mut PgArchive, dir: &str, bad: &mut Vec<String>) {
    let entries = match a.list_dir(dir) { Ok(v)=>v, Err(e)=>{ bad.push(format!("LIST {dir}: {e}")); return; } };
    for e in entries {
        if e.is_dir { walk(a, &e.path, bad); continue; }
        if let Err(err) = a.read_file(&e.path) { bad.push(format!("{} :: {}", e.path, err)); }
    }
}
fn main(){
    let path = PathBuf::from(std::env::args().nth(1).unwrap());
    let mut a = PgArchive::open(&path).unwrap();
    let mut bad=Vec::new();
    walk(&mut a, "", &mut bad);
    println!("bad={}", bad.len());
    for b in bad.iter().take(30) { println!("{}", b); }
}
