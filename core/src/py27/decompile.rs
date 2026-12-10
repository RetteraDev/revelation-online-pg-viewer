use crate::py27::marshal;
use crate::Result;

#[derive(Debug, Clone)]
pub struct Decompiled {
    pub source: String,
    pub clean: bool,
}

/// Декомпиляция через pycdc (Rust).
/// Берём исходные байты `.o`/`.pyo`, нормализуем в стандартный Python 2.7 pyc,
/// затем отдаём в pycdc.
pub fn decompile_bytes(data: &[u8]) -> Result<Decompiled> {
    let pyc = marshal::normalize_to_pyc(data)?;
    let module = pycdc::PycModule::from_bytes(&pyc)
        .map_err(|e| crate::RevError::format(format!("pycdc parse: {e}")))?;
    let version = module.version();
    let dec = pycdc::decompiler::decompile(&module.code, version)
        .map_err(|e| crate::RevError::format(format!("pycdc decompile: {e}")))?;
    let source = pycdc::codegen::generate(&dec.body, version, dec.clean);
    Ok(Decompiled { source, clean: dec.clean })
}
