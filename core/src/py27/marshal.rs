use crate::{Result, RevError};

pub const PY27_MAGIC: &[u8; 4] = b"\x03\xf3\r\n";
pub const CS_MAGIC: &[u8; 2] = b"CS";

#[derive(Debug, Clone)]
pub enum PyConst {
    None,
    Bool(bool),
    Int(i32),
    Int64(i64),
    Float(f64),
    Bytes(Vec<u8>),
    Unicode(String),
    Tuple(Vec<PyConst>),
    List(Vec<PyConst>),
    Dict(Vec<(PyConst, PyConst)>),
    Set(Vec<PyConst>),
    FrozenSet(Vec<PyConst>),
    Code(CodeObject),
    // Редко встречается, но не теряем
    Ellipsis,
    StopIter,
    Long(String),
}

#[derive(Debug, Clone)]
pub struct CodeObject {
    pub argcount: i32,
    pub nlocals: i32,
    pub stacksize: i32,
    pub flags: i32,
    pub code: Vec<u8>,
    pub consts: Vec<PyConst>,
    pub names: Vec<String>,
    pub varnames: Vec<String>,
    pub freevars: Vec<String>,
    pub cellvars: Vec<String>,
    pub filename: String,
    pub name: String,
    pub firstlineno: i32,
    pub lnotab: Vec<u8>,
    /// Смещение payload co_code внутри marshal-буфера (для in-place ремапа опкодов).
    pub code_offset: usize,
}

pub struct LoadedScript {
    pub code: CodeObject,
    pub is_game_opcodes: bool,
    pub has_header: bool,
}

struct Reader<'a> {
    b: &'a [u8],
    p: usize,
    refs: Vec<PyConst>,
}

impl<'a> Reader<'a> {
    fn new(b: &'a [u8]) -> Self { Self { b, p: 0, refs: Vec::new() } }

    fn eof(&self) -> bool { self.p >= self.b.len() }

    fn need(&self, n: usize) -> Result<()> {
        if self.p + n > self.b.len() {
            return Err(RevError::format("marshal: неожиданный конец данных"));
        }
        Ok(())
    }

    fn u8(&mut self) -> Result<u8> {
        self.need(1)?;
        let v = self.b[self.p];
        self.p += 1;
        Ok(v)
    }

    fn i32(&mut self) -> Result<i32> {
        self.need(4)?;
        let v = i32::from_le_bytes(self.b[self.p..self.p+4].try_into().unwrap());
        self.p += 4;
        Ok(v)
    }

    fn i64(&mut self) -> Result<i64> {
        self.need(8)?;
        let v = i64::from_le_bytes(self.b[self.p..self.p+8].try_into().unwrap());
        self.p += 8;
        Ok(v)
    }

    fn f64(&mut self) -> Result<f64> {
        self.need(8)?;
        let v = f64::from_le_bytes(self.b[self.p..self.p+8].try_into().unwrap());
        self.p += 8;
        Ok(v)
    }

    fn bytes_n(&mut self, n: usize) -> Result<Vec<u8>> {
        self.need(n)?;
        let v = self.b[self.p..self.p+n].to_vec();
        self.p += n;
        Ok(v)
    }

    fn read_str_bytes(&mut self) -> Result<Vec<u8>> {
        let n = self.i32()?;
        if n < 0 { return Err(RevError::format("marshal: отрицательная длина строки")); }
        self.bytes_n(n as usize)
    }

    fn read_text(&mut self) -> Result<String> {
        let b = self.read_str_bytes()?;
        // В именах/filename в py2 обычно utf-8/latin1, отдаём как есть
        Ok(String::from_utf8_lossy(&b).to_string())
    }

    fn read_object(&mut self) -> Result<PyConst> {
        let t = self.u8()? as char;
        match t {
            '0' => Ok(PyConst::None),
            'N' => Ok(PyConst::None),
            'F' => Ok(PyConst::Bool(false)),
            'T' => Ok(PyConst::Bool(true)),
            'S' => Ok(PyConst::StopIter),
            '.' => Ok(PyConst::Ellipsis),
            'i' => Ok(PyConst::Int(self.i32()?)),
            'I' => Ok(PyConst::Int64(self.i64()?)),
            'f' => { // ascii float (py2)
                let n = self.u8()? as usize;
                let s = self.bytes_n(n)?;
                let txt = String::from_utf8_lossy(&s);
                let v: f64 = txt.trim().parse().unwrap_or(0.0);
                Ok(PyConst::Float(v))
            }
            'g' => Ok(PyConst::Float(self.f64()?)),
            'l' => { // long: n digits (int16), value = sum(d[i] * 32768^i)
                let n = self.i32()?;
                let mut negative = false;
                let mut count = n;
                if count < 0 { negative = true; count = -count; }
                let mut digits: Vec<i64> = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    self.need(2)?;
                    let d = i16::from_le_bytes(self.b[self.p..self.p+2].try_into().unwrap()) as i64;
                    self.p += 2;
                    digits.push(d);
                }
                // Простое десятичное представление через i128/BigUint не тащим
                // Для простоты храним как hex/decimal через i128 когда влазит
                let mut val: i128 = 0;
                let mut base: i128 = 1;
                let mut fits = true;
                for d in &digits {
                    // base может переполниться i128 на больших long, но редко в игровых скриптах
                    if let Some(term) = (*d as i128).checked_mul(base) {
                        if let Some(v2) = val.checked_add(term) {
                            val = v2;
                        } else { fits = false; break; }
                    } else { fits = false; break; }
                    if let Some(b2) = base.checked_mul(32768) { base = b2; } else { fits = false; break; }
                }
                if fits {
                    if negative { val = -val; }
                    Ok(PyConst::Long(val.to_string()))
                } else {
                    // fallback: сохраняем как marker
                    Ok(PyConst::Long(if negative { "<-long>".to_string() } else { "<long>".to_string() }))
                }
            }
            's' | 't' => {
                let b = self.read_str_bytes()?;
                if t == 't' { self.refs.push(PyConst::Bytes(b.clone())); }
                Ok(PyConst::Bytes(b))
            }
            'u' => {
                let b = self.read_str_bytes()?;
                Ok(PyConst::Unicode(String::from_utf8_lossy(&b).to_string()))
            }
            'R' => {
                let idx = self.i32()?;
                if idx < 0 || (idx as usize) >= self.refs.len() {
                    return Err(RevError::format("marshal: плохой REF"));
                }
                Ok(self.refs[idx as usize].clone())
            }
            '(' => {
                let n = self.i32()?;
                let mut v = Vec::with_capacity(n.max(0) as usize);
                for _ in 0..n { v.push(self.read_object()?); }
                Ok(PyConst::Tuple(v))
            }
            '[' => {
                let n = self.i32()?;
                let mut v = Vec::with_capacity(n.max(0) as usize);
                for _ in 0..n { v.push(self.read_object()?); }
                Ok(PyConst::List(v))
            }
            '{' => {
                let mut v = Vec::new();
                loop {
                    if self.eof() { break; }
                    // dict ends with '0'
                    if self.b[self.p] as char == '0' { self.p += 1; break; }
                    let k = self.read_object()?;
                    if self.eof() { break; }
                    if self.b[self.p] as char == '0' { self.p += 1; break; }
                    let val = self.read_object()?;
                    v.push((k, val));
                }
                Ok(PyConst::Dict(v))
            }
            '<' | '>' => {
                let n = self.i32()?;
                let mut v = Vec::with_capacity(n.max(0) as usize);
                for _ in 0..n { v.push(self.read_object()?); }
                if t == '<' { Ok(PyConst::Set(v)) } else { Ok(PyConst::FrozenSet(v)) }
            }
                        'c' => {
                let argcount = self.i32()?;
                let nlocals = self.i32()?;
                let stacksize = self.i32()?;
                let flags = self.i32()?;

                // code bytes + смещение payload (нужно для патча опкодов)
                let ct = self.u8()? as char;
                if ct != 's' && ct != 't' {
                    return Err(RevError::format(format!("marshal: code.code не string (тип '{ct}')")));
                }
                let code_len = self.i32()?;
                if code_len < 0 { return Err(RevError::format("marshal: отрицательная длина code")); }
                let code_offset = self.p;
                let code = self.bytes_n(code_len as usize)?;
                if ct == 't' { self.refs.push(PyConst::Bytes(code.clone())); }

                let consts = match self.read_object()? { PyConst::Tuple(v) => v, PyConst::List(v) => v, _ => return Err(RevError::format("marshal: code.consts не tuple")) };
                let names = read_names(self.read_object()?)?;
                let varnames = read_names(self.read_object()?)?;
                let freevars = read_names(self.read_object()?)?;
                let cellvars = read_names(self.read_object()?)?;
                let filename = read_text_obj(self.read_object()?)?;
                let name = read_text_obj(self.read_object()?)?;
                let firstlineno = self.i32()?;
                let lnotab = match self.read_object()? { PyConst::Bytes(b) => b, PyConst::None => Vec::new(), _ => Vec::new() };
                Ok(PyConst::Code(CodeObject { argcount, nlocals, stacksize, flags, code, consts, names, varnames, freevars, cellvars, filename, name, firstlineno, lnotab, code_offset }))
            }
            _ => Err(RevError::format(format!("marshal: неизвестный тип '{t}' (0x{:02X}) на позиции {}", t as u8, self.p.saturating_sub(1)))),
        }
    }
}

fn read_names(v: PyConst) -> Result<Vec<String>> {
    let items = match v { PyConst::Tuple(v) => v, PyConst::List(v) => v, _ => return Err(RevError::format("marshal: имена не tuple")) };
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        out.push(match it {
            PyConst::Bytes(b) => String::from_utf8_lossy(&b).to_string(),
            PyConst::Unicode(s) => s,
            _ => return Err(RevError::format("marshal: имя не строка")),
        });
    }
    Ok(out)
}

fn read_text_obj(v: PyConst) -> Result<String> {
    match v {
        PyConst::Bytes(b) => Ok(String::from_utf8_lossy(&b).to_string()),
        PyConst::Unicode(s) => Ok(s),
        _ => Err(RevError::format("marshal: ожидалась строка")),
    }
}

pub fn load_script(data: &[u8]) -> Result<LoadedScript> {
    if data.starts_with(CS_MAGIC) {
        return Err(RevError::format("CS-контейнер (не marshal), пока не поддерживается"));
    }

    let (buf, has_header, is_game) = if data.starts_with(PY27_MAGIC) {
        // .pyo/.pyc: magic(4) + mtime(4) + marshal
        if data.len() < 8 { return Err(RevError::format("pyc слишком короткий")); }
        (&data[8..], true, false)
    } else {
        (data, false, true)
    };

    let mut r = Reader::new(buf);
    let obj = r.read_object()?;
    let code = match obj {
        PyConst::Code(c) => c,
        _ => return Err(RevError::format("marshal: верхний объект не code")),
    };
    Ok(LoadedScript { code, is_game_opcodes: is_game, has_header })
}


/// Превращает `.o/.pyo` байты в стандартный Python 2.7 pyc.
/// Для `.o` (game opcodes) опкоды ремапятся в standard in-place.
pub fn normalize_to_pyc(data: &[u8]) -> Result<Vec<u8>> {
    use crate::py27::opcodes;

    if data.starts_with(CS_MAGIC) {
        return Err(RevError::format("CS-контейнер (не marshal), пока не поддерживается"));
    }
    if data.starts_with(PY27_MAGIC) {
        // Уже стандартный pyc
        return Ok(data.to_vec());
    }

    // Headerless marshal + game opcodes.
    let mut buf = data.to_vec();
    let mut r = Reader::new(data);
    let obj = r.read_object()?;
    let PyConst::Code(code) = obj else {
        return Err(RevError::format("marshal: верхний объект не code"));
    };

    let mut codes: Vec<&CodeObject> = Vec::new();
    collect_code_refs(&code, &mut codes);
    for c in codes {
        remap_code_inplace(&mut buf, c.code_offset, &c.code, opcodes::map());
    }

    let mut out = Vec::with_capacity(8 + buf.len());
    out.extend_from_slice(PY27_MAGIC);
    out.extend_from_slice(&0u32.to_le_bytes()); // mtime
    out.extend_from_slice(&buf);
    Ok(out)
}

fn collect_code_refs<'a>(code: &'a CodeObject, out: &mut Vec<&'a CodeObject>) {
    out.push(code);
    for c in &code.consts {
        if let PyConst::Code(child) = c {
            collect_code_refs(child, out);
        }
    }
}

fn remap_code_inplace(buf: &mut [u8], code_offset: usize, code: &[u8], map: &crate::py27::opcodes::OpcodeMap) {
    let mut i = 0usize;
    while i < code.len() {
        let op = code[i];
        let pos = code_offset + i;
        if pos < buf.len() {
            if let Some(std) = map.game_to_std.get(&op) {
                buf[pos] = *std;
            }
        }
        i += if op >= crate::py27::opcodes::HAVE_ARGUMENT { 3 } else { 1 };
    }
}
