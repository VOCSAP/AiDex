use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// Where the relay keeps its files, all under `<home>/.aidex`.
#[derive(Clone, Debug)]
pub struct Layout {
    pub aidex_dir: PathBuf,
    pub daemon_dir: PathBuf,
    pub key_path: PathBuf,
}

impl Layout {
    pub fn under(home: &Path) -> Layout {
        let aidex_dir = home.join(".aidex");
        Layout {
            daemon_dir: aidex_dir.join("daemon"),
            key_path: aidex_dir.join("daemon.key"),
            aidex_dir,
        }
    }

    pub fn state_path(&self, root_id: &str) -> PathBuf {
        self.daemon_dir.join(format!("{root_id}.json"))
    }

    pub fn launch_lock_path(&self, root_id: &str) -> PathBuf {
        self.daemon_dir.join(format!("{root_id}.launch"))
    }

    pub fn daemon_log_path(&self) -> PathBuf {
        self.daemon_dir.join("daemon.out.log")
    }
}

#[cfg(windows)]
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").map(PathBuf::from)
}

#[cfg(not(windows))]
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Canonical path of the directory holding `build/index.js`, spelled like
/// Node's `fs.realpathSync.native` (no `\\?\` prefix on Windows).
pub fn canonical_code_root(entry: &Path) -> io::Result<String> {
    let dir = entry
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "entry has no parent"))?;
    let canonical = std::fs::canonicalize(dir)?;
    let text = canonical.to_string_lossy().into_owned();
    Ok(strip_verbatim_prefix(&text))
}

fn strip_verbatim_prefix(text: &str) -> String {
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(text).to_string()
}

/// First 8 hexadecimal characters of the SHA-256 of the UTF-8 code root.
pub fn root_id(code_root: &str) -> String {
    let digest = Sha256::digest(code_root.as_bytes());
    digest.iter().take(4).map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_id_vector() {
        assert_eq!(root_id(r"C:\Users\x\AiDex\build"), "9096ec6b");
    }

    #[test]
    fn verbatim_prefix_is_stripped() {
        assert_eq!(strip_verbatim_prefix(r"\\?\C:\a\build"), r"C:\a\build");
        assert_eq!(strip_verbatim_prefix(r"\\?\UNC\srv\sh\build"), r"\\srv\sh\build");
        assert_eq!(strip_verbatim_prefix("/home/a/build"), "/home/a/build");
    }
}
