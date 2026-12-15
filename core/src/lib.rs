pub mod pg;
pub mod vfs;
#[cfg(feature = "py27")]
pub mod py27;
#[cfg(feature = "wasm")]
pub mod wasm_api;

#[derive(Debug, thiserror::Error)]
pub enum RevError {
    #[error("Не удалось прочитать файл {path}: {source}")]
    Io {
        path: std::path::PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("{0}")]
    Format(String),
}

pub type Result<T> = std::result::Result<T, RevError>;

impl RevError {
    pub fn format(msg: impl Into<String>) -> Self {
        Self::Format(msg.into())
    }
}

fn io_err(path: impl AsRef<std::path::Path>, source: std::io::Error) -> RevError {
    RevError::Io {
        path: path.as_ref().to_path_buf(),
        source,
    }
}

pub(crate) fn read_file_bytes(path: impl AsRef<std::path::Path>) -> Result<Vec<u8>> {
    let path = path.as_ref();
    std::fs::read(path).map_err(|e| io_err(path, e))
}

pub(crate) fn write_file_bytes(path: impl AsRef<std::path::Path>, bytes: &[u8]) -> Result<()> {
    let path = path.as_ref();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| io_err(parent, e))?;
    }
    std::fs::write(path, bytes).map_err(|e| io_err(path, e))
}
