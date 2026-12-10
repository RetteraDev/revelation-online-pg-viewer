use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const HAVE_ARGUMENT: u8 = 90;

const MAP_JSON: &str = include_str!("opcode_map.json");

#[derive(Debug, Deserialize)]
struct MapFile {
    game_to_standard: HashMap<String, u8>,
    standard_to_game: HashMap<String, u8>,
    #[serde(default)]
    game_names: HashMap<String, String>,
    standard_names: HashMap<String, String>,
}

#[derive(Debug)]
pub struct OpcodeMap {
    pub game_to_std: HashMap<u8, u8>,
    pub std_to_game: HashMap<u8, u8>,
    pub std_names: HashMap<u8, String>,
    pub has_name: HashSet<u8>,
    pub has_const: HashSet<u8>,
    pub has_local: HashSet<u8>,
    pub has_jrel: HashSet<u8>,
    pub has_jabs: HashSet<u8>,
    pub has_compare: HashSet<u8>,
    pub has_free: HashSet<u8>,
}

static MAP: OnceLock<OpcodeMap> = OnceLock::new();

fn op(names: &HashMap<String, u8>, n: &str) -> Option<u8> {
    names.get(n).copied()
}

fn set(names: &HashMap<String, u8>, items: &[&str]) -> HashSet<u8> {
    items.iter().filter_map(|n| op(names, n)).collect()
}

pub fn map() -> &'static OpcodeMap {
    MAP.get_or_init(|| {
        let raw: MapFile = serde_json::from_str(MAP_JSON).expect("opcode_map.json битый");
        let mut std_name_to_op = HashMap::new();
        for (k, v) in &raw.standard_names {
            if let Ok(op) = k.parse::<u8>() {
                std_name_to_op.insert(v.clone(), op);
            }
        }
        let game_to_std: HashMap<u8, u8> = raw
            .game_to_standard
            .iter()
            .filter_map(|(k, v)| Some((k.parse().ok()?, *v)))
            .collect();
        let std_to_game: HashMap<u8, u8> = raw
            .standard_to_game
            .iter()
            .filter_map(|(k, v)| Some((k.parse().ok()?, *v)))
            .collect();
        let std_names: HashMap<u8, String> = raw
            .standard_names
            .iter()
            .filter_map(|(k, v)| Some((k.parse().ok()?, v.clone())))
            .collect();

        OpcodeMap {
            game_to_std,
            std_to_game,
            std_names,
            has_name: set(&std_name_to_op, &["STORE_NAME","DELETE_NAME","STORE_ATTR","DELETE_ATTR","STORE_GLOBAL","DELETE_GLOBAL","LOAD_NAME","LOAD_ATTR","IMPORT_NAME","IMPORT_FROM","LOAD_GLOBAL"]),
            has_const: set(&std_name_to_op, &["LOAD_CONST"]),
            has_local: set(&std_name_to_op, &["LOAD_FAST","STORE_FAST","DELETE_FAST"]),
            has_jrel: set(&std_name_to_op, &["FOR_ITER","JUMP_FORWARD","SETUP_LOOP","SETUP_EXCEPT","SETUP_FINALLY","SETUP_WITH"]),
            has_jabs: set(&std_name_to_op, &["JUMP_IF_FALSE_OR_POP","JUMP_IF_TRUE_OR_POP","JUMP_ABSOLUTE","POP_JUMP_IF_FALSE","POP_JUMP_IF_TRUE","CONTINUE_LOOP"]),
            has_compare: set(&std_name_to_op, &["COMPARE_OP"]),
            has_free: set(&std_name_to_op, &["MAKE_CLOSURE","LOAD_CLOSURE","LOAD_DEREF","STORE_DEREF"]),
        }
    })
}

pub fn std_name(op: u8) -> String {
    map().std_names.get(&op).cloned().unwrap_or_else(|| format!("<{op}>"))
}

pub fn to_std(op: u8, game: bool) -> u8 {
    if game {
        map().game_to_std.get(&op).copied().unwrap_or(op)
    } else {
        op
    }
}

pub fn remap_code_game_to_std(code: &[u8]) -> Vec<u8> {
    let mut out = code.to_vec();
    let mut i = 0usize;
    while i < out.len() {
        let op = out[i];
        if let Some(std) = map().game_to_std.get(&op) {
            out[i] = *std;
        }
        i += if op >= HAVE_ARGUMENT { 3 } else { 1 };
    }
    out
}
