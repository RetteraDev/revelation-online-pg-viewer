fn main(){
    let raw = std::fs::read(std::env::args().nth(1).unwrap()).unwrap();
    let comp = revonline_core::pg::lz4_modified_compress(&raw);
    std::fs::write(r"C:\Users\Rettera\AppData\Local\Temp\opencode\comp.bin", &comp).unwrap();
    std::fs::write(r"C:\Users\Rettera\AppData\Local\Temp\opencode\raw.bin", &raw).unwrap();
    println!("raw={} comp={}", raw.len(), comp.len());
    match revonline_core::pg::lz4_modified_decompress(&comp, raw.len()) {
        Ok(out) => println!("ok={} out={}", out==raw, out.len()),
        Err(e) => println!("ERR {e}"),
    }
}
