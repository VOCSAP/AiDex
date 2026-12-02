//! Exclusive launch lock and detached start of the daemon.

use std::fs::OpenOptions;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, SystemTime};

use crate::{log, proc};

/// Held by the relay that won the launch race; the file is removed on drop.
#[derive(Debug)]
pub struct LaunchLock {
    path: PathBuf,
}

impl Drop for LaunchLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

pub enum Lock {
    Won(LaunchLock),
    Lost,
}

/// Creates `path` exclusively. A lock older than `stale` or whose owner is
/// dead is removed once and the creation retried.
pub fn try_lock(path: &Path, stale: Duration) -> io::Result<Lock> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    for attempt in 0..2 {
        match OpenOptions::new().write(true).create_new(true).open(path) {
            Ok(mut f) => {
                let _ = write!(f, "{}", std::process::id());
                return Ok(Lock::Won(LaunchLock {
                    path: path.to_path_buf(),
                }));
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                if attempt == 1 || !is_stale(path, stale) {
                    return Ok(Lock::Lost);
                }
                let _ = std::fs::remove_file(path);
            }
            Err(e) => return Err(e),
        }
    }
    Ok(Lock::Lost)
}

fn is_stale(path: &Path, stale: Duration) -> bool {
    let age = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok());
    if age.is_some_and(|a| a > stale) {
        return true;
    }
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| t.trim().parse::<u32>().ok())
        .is_some_and(|pid| !proc::is_alive(pid))
}

fn inherited_for_daemon(name: &str) -> bool {
    let n = if cfg!(windows) {
        name.to_ascii_uppercase()
    } else {
        name.to_string()
    };
    !(n == "AIDEX_TOOLS_DISABLE" || n == "NODE_OPTIONS" || n.starts_with("CLAUDE_CODE_"))
}

/// `Command::spawn` passes `bInheritHandles=TRUE` on Windows, so a child
/// inherits every inheritable handle of the relay, redirected or not. The
/// relay's own stdin, stdout and stderr belong to one session and must not
/// outlive it inside the shared daemon. `Stdio::inherit` duplicates them for
/// its own child, so the direct-server fallback is unaffected.
#[cfg(windows)]
fn keep_std_handles_private() {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        let handle = unsafe { GetStdHandle(which) };
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
            unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
        }
    }
}

#[cfg(not(windows))]
fn keep_std_handles_private() {}

#[cfg(windows)]
fn detach(cmd: &mut Command, breakaway: bool) {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let mut flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;
    if breakaway {
        flags |= CREATE_BREAKAWAY_FROM_JOB;
    }
    cmd.creation_flags(flags);
}

#[cfg(unix)]
fn detach(cmd: &mut Command, _breakaway: bool) {
    use std::os::unix::process::CommandExt;
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

/// Starts `<node> <entry> daemon run` detached, without a window, in
/// `aidex_dir`, its output appended to `log_path`. A job that forbids
/// breakaway refuses the flag; the daemon is then started without it and the
/// fact is logged.
pub fn spawn_daemon(node: &Path, entry: &Path, aidex_dir: &Path, log_path: &Path) -> io::Result<Child> {
    if let Some(dir) = log_path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    keep_std_handles_private();
    let attempt = |breakaway: bool| -> io::Result<Child> {
        let out = OpenOptions::new().create(true).append(true).open(log_path)?;
        let err = out.try_clone()?;
        let mut cmd = Command::new(node);
        cmd.arg(entry)
            .args(["daemon", "run"])
            .current_dir(aidex_dir)
            .stdin(Stdio::null())
            .stdout(out)
            .stderr(err);
        for (name, _) in std::env::vars_os() {
            if name.to_str().is_none_or(|n| !inherited_for_daemon(n)) {
                cmd.env_remove(&name);
            }
        }
        detach(&mut cmd, breakaway);
        cmd.spawn()
    };
    if !cfg!(windows) {
        return attempt(false);
    }
    attempt(true).or_else(|e| {
        log(&format!(
            "launch with CREATE_BREAKAWAY_FROM_JOB refused ({e}); retrying without it, the daemon will end with the job that holds this relay"
        ));
        attempt(false)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aidex-relay-launch-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn second_locker_loses_while_the_first_holds_the_lock() {
        let path = scratch("excl").join("a.launch");
        let first = try_lock(&path, Duration::from_secs(15)).unwrap();
        assert!(matches!(first, Lock::Won(_)));
        assert!(matches!(try_lock(&path, Duration::from_secs(15)).unwrap(), Lock::Lost));
        drop(first);
        assert!(matches!(try_lock(&path, Duration::from_secs(15)).unwrap(), Lock::Won(_)));
    }

    #[test]
    fn lock_of_a_dead_owner_is_taken_over() {
        let path = scratch("dead").join("a.launch");
        std::fs::write(&path, "4000000000").unwrap();
        assert!(matches!(try_lock(&path, Duration::from_secs(15)).unwrap(), Lock::Won(_)));
    }

    #[test]
    fn lock_older_than_the_stale_delay_is_taken_over() {
        let path = scratch("old").join("a.launch");
        std::fs::write(&path, std::process::id().to_string()).unwrap();
        std::thread::sleep(Duration::from_millis(60));
        assert!(matches!(try_lock(&path, Duration::from_millis(10)).unwrap(), Lock::Won(_)));
    }

    #[test]
    fn lock_of_a_live_owner_is_respected() {
        let path = scratch("live").join("a.launch");
        std::fs::write(&path, std::process::id().to_string()).unwrap();
        assert!(matches!(try_lock(&path, Duration::from_secs(15)).unwrap(), Lock::Lost));
    }

    #[test]
    fn daemon_environment_drops_session_variables() {
        assert!(!inherited_for_daemon("AIDEX_TOOLS_DISABLE"));
        assert!(!inherited_for_daemon("CLAUDE_CODE_SSE_PORT"));
        assert!(!inherited_for_daemon("NODE_OPTIONS"));
        assert!(inherited_for_daemon("PATH"));
        assert!(inherited_for_daemon("AIDEX_SUCCESS_MODE"));
    }
}
