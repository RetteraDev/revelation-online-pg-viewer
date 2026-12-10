use std::env;

use revonline_core::pg::PgArchive;

fn main() {
    // Пример:
    // pg_demo.exe "C:\...\entities.pg" root
    // pg_demo.exe "C:\...\entities.pg" list client
    // pg_demo.exe "C:\...\entities.pg" read client\actor.o
    // pg_demo.exe "C:\...\entities.pg" extract .\out
    let mut args = env::args().skip(1);
    let archive_path = args.next().expect("укажи путь к .pg");
    let cmd = args.next().unwrap_or_else(|| "root".to_string());
    let arg = args.next().unwrap_or_default();

    let mut archive = PgArchive::open(&archive_path).expect("не удалось открыть архив");
    println!("entries={}", archive.entry_count());

    match cmd.as_str() {
        "root" => {
            let items = archive.list_dir("").expect("не удалось прочитать корень");
            for it in items {
                println!(
                    "{}\t{}\t{}\t{}\t{}",
                    if it.is_dir { "dir" } else { "file" },
                    it.name,
                    it.extension,
                    it.size,
                    it.path
                );
            }
        }
        "list" => {
            let items = archive.list_dir(&arg).expect("не удалось прочитать папку");
            for it in items {
                println!(
                    "{}\t{}\t{}\t{}\t{}",
                    if it.is_dir { "dir" } else { "file" },
                    it.name,
                    it.extension,
                    it.size,
                    it.path
                );
            }
        }
        "read" => {
            let bytes = archive.read_file(&arg).expect("не удалось прочитать файл");
            let show = bytes.len().min(100);
            println!("path={arg}");
            println!("size={}", bytes.len());
            println!("preview_hex={}", hex_preview(&bytes[..show]));
            println!("preview_text={}", text_preview(&bytes[..show]));
        }
        "extract" => {
            let out = if arg.is_empty() { "extracted_out".to_string() } else { arg };
            let report = archive.extract_all(&out).expect("не удалось извлечь архив");
            println!("files={} dirs={} errors={} out={}", report.files, report.dirs, report.errors, out);
        }
        _ => {
            eprintln!("команды: root | list <dir> | read <path> | extract <outdir>");
            std::process::exit(2);
        }
    }
}

fn hex_preview(bytes: &[u8]) -> String {
    let mut s = String::new();
    for (i, b) in bytes.iter().enumerate() {
        if i > 0 {
            s.push(' ');
        }
        s.push_str(&format!("{b:02X}"));
    }
    s
}

fn text_preview(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| {
            let c = *b as char;
            if c.is_ascii_graphic() || c == ' ' { c } else { '.' }
        })
        .collect()
}
