use crate::py27::marshal::{CodeObject, PyConst};
use crate::py27::opcodes::{self, HAVE_ARGUMENT};

const CMP_OP: [&str; 12] = ["<","<=", "==", "!=", ">", ">=", "in", "not in", "is", "is not", "exception match", "BAD"];

pub fn disassemble(code: &CodeObject, game: bool, nested: bool) -> String {
    let mut out = String::new();
    let mut codes: Vec<&CodeObject> = Vec::new();
    if nested {
        walk(code, &mut codes);
    } else {
        codes.push(code);
    }

    for (idx, c) in codes.iter().enumerate() {
        if idx > 0 { out.push('\n'); }
        out.push_str(&format!("# code: {}  file: {}  firstlineno: {}  code={} bytes\n", c.name, c.filename, c.firstlineno, c.code.len()));
        out.push_str(&format!("Disassembly of {}:\n", c.name));

        let starts = line_starts(c);
        let mut last_line: i32 = -1;
        let mut p: usize = 0;
        let bc = &c.code;
        while p < bc.len() {
            let raw_op = bc[p];
            let (arg, size) = if raw_op >= HAVE_ARGUMENT {
                if p + 2 >= bc.len() { break; }
                let a = (bc[p + 1] as u16 | ((bc[p + 2] as u16) << 8)) as i32;
                (Some(a), 3usize)
            } else { (None, 1usize) };

            let std_op = opcodes::to_std(raw_op, game);
            let name = opcodes::std_name(std_op);
            let line = line_for(&starts, p as i32);
            let line_text = if line == last_line { "   ".to_string() } else { format!("{:3}", line) };
            last_line = line;

            let operand = render_operand(c, std_op, arg, p, size);
            if let Some(a) = arg {
                if operand.is_empty() {
                    out.push_str(&format!("{} {:8} {:<24} {:>5}\n", line_text, p, name, a));
                } else {
                    out.push_str(&format!("{} {:8} {:<24} {:>5}  {}\n", line_text, p, name, a, operand));
                }
            } else {
                out.push_str(&format!("{} {:8} {:<24}\n", line_text, p, name));
            }
            p += size;
        }
    }
    out
}

/// Рекурсивно собирает code object'ы из consts (вложенные функции/классы).
fn walk<'a>(code: &'a CodeObject, out: &mut Vec<&'a CodeObject>) {
    out.push(code);
    for c in &code.consts {
        if let PyConst::Code(child) = c {
            walk(child, out);
        }
    }
}

fn line_starts(code: &CodeObject) -> Vec<(i32,i32)> {
    let mut starts = vec![(0i32, code.firstlineno)];
    let mut addr: i32 = 0;
    let mut line: i32 = code.firstlineno;
    let t = &code.lnotab;
    let mut i = 0usize;
    while i + 1 < t.len() {
        addr += t[i] as i32;
        let mut inc = t[i+1] as i32;
        if inc >= 0x80 { inc -= 0x100; }
        line += inc;
        starts.push((addr, line));
        i += 2;
    }
    starts
}

fn line_for(starts: &[(i32,i32)], offset: i32) -> i32 {
    let mut line = starts.get(0).map(|x| x.1).unwrap_or(0);
    for (addr, l) in starts {
        if *addr > offset { break; }
        line = *l;
    }
    line
}

fn render_operand(code: &CodeObject, std_op: u8, arg: Option<i32>, offset: usize, size: usize) -> String {
    let Some(a) = arg else { return String::new(); };
    let m = opcodes::map();
    let idx = a as usize;
    if m.has_const.contains(&std_op) {
        return code.consts.get(idx).map(const_repr).unwrap_or_else(|| "?".to_string());
    }
    if m.has_name.contains(&std_op) {
        return code.names.get(idx).cloned().unwrap_or_else(|| "?".to_string());
    }
    if m.has_local.contains(&std_op) {
        return code.varnames.get(idx).cloned().unwrap_or_else(|| "?".to_string());
    }
    if m.has_compare.contains(&std_op) {
        return CMP_OP.get(idx).copied().unwrap_or("BAD").to_string();
    }
    if m.has_free.contains(&std_op) {
        if idx < code.cellvars.len() { return code.cellvars[idx].clone(); }
        let j = idx.saturating_sub(code.cellvars.len());
        if j < code.freevars.len() { return code.freevars[j].clone(); }
        return "?".to_string();
    }
    if m.has_jrel.contains(&std_op) {
        return format!("to {}", offset + size + (a as usize));
    }
    if m.has_jabs.contains(&std_op) {
        return format!("to {}", a);
    }
    String::new()
}

fn const_repr(v: &PyConst) -> String {
    match v {
        PyConst::None => "None".to_string(),
        PyConst::Bool(b) => if *b { "True".to_string() } else { "False".to_string() },
        PyConst::Int(i) => i.to_string(),
        PyConst::Int64(i) => i.to_string(),
        PyConst::Float(f) => {
            let s = format!("{}", f);
            if s.contains('.') || s.contains('e') || s.contains('E') { s } else { format!("{}.0", s) }
        }
        PyConst::Bytes(b) => bytes_repr(b),
        PyConst::Unicode(s) => format!("{:?}", s),
        PyConst::Tuple(items) => {
            if items.is_empty() { return "()".to_string(); }
            let inner: Vec<String> = items.iter().map(const_repr).collect();
            if items.len() == 1 { format!("({},)", inner[0]) } else { format!("({})", inner.join(", ")) }
        }
        PyConst::List(items) => {
            let inner: Vec<String> = items.iter().map(const_repr).collect();
            format!("[{}]", inner.join(", "))
        }
        PyConst::Dict(items) => {
            let inner: Vec<String> = items.iter().map(|(k,v)| format!("{}: {}", const_repr(k), const_repr(v))).collect();
            format!("{{{}}}", inner.join(", "))
        }
        PyConst::Set(items) => {
            let inner: Vec<String> = items.iter().map(const_repr).collect();
            format!("{{{}}}", inner.join(", "))
        }
        PyConst::FrozenSet(items) => {
            let inner: Vec<String> = items.iter().map(const_repr).collect();
            format!("frozenset({{{}}})", inner.join(", "))
        }
        PyConst::Code(c) => format!("<code object {}>", c.name),
        PyConst::Ellipsis => "Ellipsis".to_string(),
        PyConst::StopIter => "StopIteration".to_string(),
        PyConst::Long(s) => s.clone(),
    }
}

fn bytes_repr(b: &[u8]) -> String {
    // Показываем как в py2 repr(str): '...' с \xNN
    let mut out = String::new();
    out.push('\'');
    for &ch in b {
        match ch {
            b'\\' => out.push_str("\\\\"),
            b'\'' => out.push_str("\\'"),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            0x20..=0x7e => out.push(ch as char),
            _ => out.push_str(&format!("\\x{:02x}", ch)),
        }
    }
    out.push('\'');
    out
}

