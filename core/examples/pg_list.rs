use revonline_core::pg::PgArchive;
fn walk(a: &mut PgArchive, dir: &str) {
    let mut entries = match a.list_dir(dir) { Ok(v)=>v, Err(_)=>return };
    entries.sort_by(|x,y| x.path.cmp(&y.path));
    for e in entries {
        if e.is_dir { walk(a, &e.path); } else { println!("{}", e.path); }
    }
}
fn main(){
    let path = std::env::args().nth(1).expect("usage: pg_list <archive.pg>");
    let mut a = PgArchive::open(&path).expect("open pg");
    walk(&mut a, "");
}
