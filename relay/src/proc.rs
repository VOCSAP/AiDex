//! Process facts read from the kernel. A fact that cannot be read is `None`.

#[cfg(windows)]
mod imp {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, TerminateProcess,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };

    const STILL_ACTIVE: u32 = 259;
    /// 100 ns ticks between 1601-01-01 and 1970-01-01, in milliseconds.
    const FILETIME_UNIX_EPOCH_MS: u64 = 11_644_473_600_000;

    struct Handle(HANDLE);

    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    fn open(pid: u32, access: u32) -> Option<Handle> {
        let h = unsafe { OpenProcess(access, 0, pid) };
        if h.is_null() {
            None
        } else {
            Some(Handle(h))
        }
    }

    pub fn is_alive(pid: u32) -> bool {
        let Some(h) = open(pid, PROCESS_QUERY_LIMITED_INFORMATION) else {
            return false;
        };
        let mut code = 0u32;
        unsafe { GetExitCodeProcess(h.0, &mut code) != 0 && code == STILL_ACTIVE }
    }

    pub fn creation_time_ms(pid: u32) -> Option<u64> {
        let h = open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exit, mut kernel, mut user) = (zero, zero, zero, zero);
        if unsafe { GetProcessTimes(h.0, &mut created, &mut exit, &mut kernel, &mut user) } == 0 {
            return None;
        }
        let ticks = ((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64;
        (ticks / 10_000).checked_sub(FILETIME_UNIX_EPOCH_MS)
    }

    pub fn terminate(pid: u32) -> std::io::Result<()> {
        let h = open(pid, PROCESS_TERMINATE).ok_or_else(std::io::Error::last_os_error)?;
        if unsafe { TerminateProcess(h.0, 1) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(unix)]
mod imp {
    use std::process::Command;
    use std::time::{SystemTime, UNIX_EPOCH};

    pub fn is_alive(pid: u32) -> bool {
        let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    /// Elapsed seconds from `ps`, so the result is only as precise as one second.
    pub fn creation_time_ms(pid: u32) -> Option<u64> {
        let out = Command::new("ps")
            .args(["-o", "etimes=", "-p", &pid.to_string()])
            .output()
            .ok()?;
        let elapsed: u64 = String::from_utf8_lossy(&out.stdout).trim().parse().ok()?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
        now.checked_sub(elapsed * 1000)
    }

    pub fn terminate(pid: u32) -> std::io::Result<()> {
        if unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

pub use imp::{creation_time_ms, is_alive};

/// Pid 0 and any pid above `i32::MAX` are refused: on POSIX they address
/// whole process groups.
pub fn terminate(pid: u32) -> std::io::Result<()> {
    if pid == 0 || pid > i32::MAX as u32 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("refusing to stop pid {pid}"),
        ));
    }
    imp::terminate(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_process_is_alive_and_was_created_in_the_past() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        assert!(is_alive(std::process::id()));
        let created = creation_time_ms(std::process::id()).unwrap();
        assert!(created <= now + 2000 && now.saturating_sub(created) < 3_600_000);
    }

    #[test]
    fn pid_zero_cannot_be_terminated() {
        assert!(terminate(0).is_err());
    }
}
