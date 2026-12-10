use std::env;
use std::fs;
use revonline_core::py27::marshal::load_script;
use revonline_core::py27::disasm;

fn main() {
    let mut args = env::args().skip(1);
    let path = args.next().expect("укажи путь к .o/.pyo");
    let data = fs::read(&path).expect("не удалось прочитать файл");
    let script = load_script(&data).expect("не удалось разобрать скрипт");
    println!("is_game_opcodes={} has_header={}", script.is_game_opcodes, script.has_header);
    print!("{}", disasm::disassemble(&script.code, script.is_game_opcodes, true));
}
