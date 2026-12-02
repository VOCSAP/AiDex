use std::path::Path;
use std::process::Command;

use crate::log;

/// Runs `<node> <entry>` with the relay's own stdio and returns its exit code.
/// No byte of stdin has been read when this is called.
pub fn run_direct(node: &Path, entry: &Path) -> i32 {
    match Command::new(node).arg(entry).status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(e) => {
            log(&format!("cannot start {}: {e}", node.display()));
            1
        }
    }
}
