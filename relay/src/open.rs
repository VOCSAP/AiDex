//! Session opening: the six cases of the state-file table, the launch race and
//! the HELLO/WELCOME exchange.

use std::io::ErrorKind;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::Child;
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::auth::{self, AuthError};
use crate::launch::{self, Lock};
use crate::log;
use crate::paths::Layout;
use crate::proc;

/// Tolerance between `started_at_ms` and the creation time read from the
/// kernel before a silent daemon's pid is stopped.
const START_TIME_TOLERANCE_MS: u64 = 2000;
const BACKOFF_FIRST_MS: u64 = 100;
const BACKOFF_MAX_MS: u64 = 5000;

#[derive(Clone, Debug)]
pub struct Timings {
    pub connect: Duration,
    pub mute: Duration,
    pub window: Duration,
    pub ping_interval: Duration,
    pub pong_timeout: Duration,
    pub queue_ttl: Duration,
    pub write: Duration,
    /// Consecutive connections cut before any CHALLENGE after which the
    /// opening stops waiting and starts a daemon.
    pub cut_limit: u32,
    pub lock_stale: Duration,
    pub poll: Duration,
    pub loser_min_ms: u64,
    pub loser_max_ms: u64,
}

impl Default for Timings {
    fn default() -> Timings {
        Timings {
            connect: Duration::from_millis(300),
            mute: Duration::from_secs(30),
            window: Duration::from_secs(10),
            ping_interval: Duration::from_secs(15),
            pong_timeout: Duration::from_secs(10),
            queue_ttl: Duration::from_secs(15),
            write: Duration::from_secs(10),
            cut_limit: 10,
            lock_stale: Duration::from_secs(15),
            poll: Duration::from_millis(100),
            loser_min_ms: 200,
            loser_max_ms: 800,
        }
    }
}

impl Timings {
    /// Defaults, each overridable by `AIDEX_RELAY_<NAME>_MS` (tests shorten them).
    pub fn from_env() -> Timings {
        let d = Timings::default();
        let ms = |name: &str, default: Duration| {
            std::env::var(format!("AIDEX_RELAY_{name}_MS"))
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .map_or(default, Duration::from_millis)
        };
        Timings {
            connect: ms("CONNECT", d.connect),
            mute: ms("MUTE", d.mute),
            window: ms("WELCOME", d.window),
            ping_interval: ms("PING", d.ping_interval),
            pong_timeout: ms("PONG", d.pong_timeout),
            queue_ttl: ms("QUEUE", d.queue_ttl),
            write: ms("WRITE", d.write),
            cut_limit: std::env::var("AIDEX_RELAY_CUT_LIMIT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(d.cut_limit),
            ..d
        }
    }
}

#[derive(Clone, Debug)]
pub struct Ctx {
    pub layout: Layout,
    pub code_root: String,
    pub root_id: String,
    pub node: PathBuf,
    pub entry: PathBuf,
    pub timings: Timings,
}

impl Ctx {
    fn hello(&self, proto: u64) -> Value {
        let cwd = std::env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let tools_disable = std::env::var_os("AIDEX_TOOLS_DISABLE")
            .map_or(Value::Null, |v| Value::String(v.to_string_lossy().into_owned()));
        json!({
            "proto": proto,
            "relay_version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "code_root": self.code_root,
            "cwd": cwd,
            "tools_disable": tools_disable,
        })
    }
}

pub struct Opened {
    pub stream: TcpStream,
    pub welcome: Value,
}

#[derive(Debug)]
pub struct StateFile {
    pub pid: u32,
    pub started_at_ms: u64,
    pub instance: String,
    pub port: u16,
}

/// `Ok(None)` when the file does not exist.
pub fn read_state(path: &std::path::Path) -> Result<Option<StateFile>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("state file is not JSON: {e}"))?;
    let field = |name: &str| format!("state file has no valid `{name}`");
    Ok(Some(StateFile {
        pid: v["pid"].as_u64().and_then(|n| u32::try_from(n).ok()).ok_or_else(|| field("pid"))?,
        started_at_ms: v["started_at_ms"].as_u64().ok_or_else(|| field("started_at_ms"))?,
        instance: v["instance"].as_str().ok_or_else(|| field("instance"))?.to_string(),
        port: v["port"].as_u64().and_then(|n| u16::try_from(n).ok()).ok_or_else(|| field("port"))?,
    }))
}

pub enum Probe {
    Ready(Opened),
    NeedLaunch(String),
    /// Accepted the connection, sent no CHALLENGE for the whole mute delay.
    Mute { pid: u32, started_at_ms: u64 },
    /// Authenticated or connected but not answering before the deadline.
    NotYet,
    /// The daemon closed the connection before any CHALLENGE.
    Cut,
    Fatal(String),
}

/// One pass over the table of the design (section 4.1). A connection is
/// attempted only when a live pid published a port, and then for at most
/// `timings.connect`.
pub fn probe(ctx: &Ctx, key: &[u8], deadline: Option<Instant>) -> Probe {
    let t = &ctx.timings;
    let state = match read_state(&ctx.layout.state_path(&ctx.root_id)) {
        Ok(Some(s)) => s,
        Ok(None) => return Probe::NeedLaunch("no state file".into()),
        Err(why) => return Probe::NeedLaunch(why),
    };
    if !proc::is_alive(state.pid) {
        return Probe::NeedLaunch(format!("state file is stale: pid {} is dead", state.pid));
    }
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, state.port));
    let mut stream = match TcpStream::connect_timeout(&addr, t.connect) {
        Ok(s) => s,
        Err(e) => {
            return Probe::NeedLaunch(format!(
                "pid {} is alive but port {} refuses connections ({e})",
                state.pid, state.port
            ))
        }
    };
    let _ = stream.set_nodelay(true);
    let now = Instant::now();
    let mute_deadline = now + t.mute;
    let auth_deadline = deadline.map_or(mute_deadline, |d| d.min(mute_deadline));
    let proto = match auth::authenticate(&mut stream, key, &state.instance, auth_deadline) {
        Ok(p) => p,
        Err(AuthError::Silent) if Instant::now() >= mute_deadline => {
            return Probe::Mute {
                pid: state.pid,
                started_at_ms: state.started_at_ms,
            }
        }
        Err(AuthError::Silent) => return Probe::NotYet,
        Err(AuthError::Cut) => return Probe::Cut,
        Err(AuthError::Refused(why)) => return Probe::NeedLaunch(why),
        Err(AuthError::Fatal(why)) => return Probe::Fatal(why),
    };
    let hello_deadline = deadline.unwrap_or_else(|| Instant::now() + t.window);
    match auth::exchange_hello(&mut stream, &ctx.hello(proto), hello_deadline) {
        Ok(welcome) => Probe::Ready(Opened { stream, welcome }),
        Err(AuthError::Silent) => Probe::NotYet,
        Err(AuthError::Cut) => Probe::NeedLaunch("connection closed after authentication".into()),
        Err(AuthError::Refused(why)) => Probe::NeedLaunch(why),
        Err(AuthError::Fatal(why)) => Probe::Fatal(why),
    }
}

#[derive(Debug)]
pub enum OpenError {
    /// No WELCOME inside the window.
    Timeout,
    Fatal(String),
    /// The daemon cannot run on this node (exit code 3).
    DaemonUnusable(String),
}

pub struct Backoff {
    next_ms: u64,
    cap_ms: u64,
}

impl Backoff {
    pub fn new() -> Backoff {
        Backoff::with_cap(BACKOFF_MAX_MS)
    }

    pub fn with_cap(cap_ms: u64) -> Backoff {
        Backoff { next_ms: BACKOFF_FIRST_MS, cap_ms }
    }

    /// The current delay plus 0 to 25 percent of jitter; the next one doubles up to 5 s.
    pub fn next(&mut self) -> Duration {
        let base = self.next_ms;
        self.next_ms = (self.next_ms * 2).min(self.cap_ms);
        Duration::from_millis(base + base * (random_below(26)) / 100)
    }
}

pub fn random_below(n: u64) -> u64 {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    u64::from_le_bytes(b) % n.max(1)
}

fn stop_silent_daemon(pid: u32, started_at_ms: u64) {
    match proc::creation_time_ms(pid) {
        Some(created) if created.abs_diff(started_at_ms) <= START_TIME_TOLERANCE_MS => {
            match proc::terminate(pid) {
                Ok(()) => log(&format!("stopped silent daemon pid {pid}")),
                Err(e) => log(&format!("cannot stop silent daemon pid {pid}: {e}")),
            }
        }
        Some(created) => log(&format!(
            "silent daemon pid {pid} left running: created at {created} ms, state file says {started_at_ms} ms"
        )),
        None => log(&format!("silent daemon pid {pid} left running: creation time unreadable")),
    }
}

/// Exit status of a daemon that cannot run on this node: the relay neither
/// starts it again nor waits for it.
const DAEMON_UNUSABLE_EXIT: i32 = 3;

fn log_tail(path: &std::path::Path) -> String {
    let text = std::fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let lines: Vec<&str> = text.lines().rev().take(5).collect();
    if lines.is_empty() {
        return "(empty)".to_string();
    }
    lines.into_iter().rev().collect::<Vec<_>>().join(" | ")
}

/// The key as last read from disk. The file is read again, with its access
/// list audited, whenever its modification time changes, and at each opening.
#[derive(Default)]
struct KeyCache {
    cached: Option<(Vec<u8>, Option<std::time::SystemTime>)>,
}

impl KeyCache {
    fn current(&mut self, layout: &Layout) -> Result<&[u8], String> {
        let stamp = || std::fs::metadata(&layout.key_path).and_then(|m| m.modified()).ok();
        let fresh = match &self.cached {
            Some((_, seen)) => seen.is_some() && *seen == stamp(),
            None => false,
        };
        if !fresh {
            let key = auth::load_or_create_key(layout)?;
            self.cached = Some((key, stamp()));
        }
        Ok(&self.cached.as_ref().map(|(k, _)| k).expect("key was just stored")[..])
    }
}

/// Opens a session, starting the daemon when the table says so. `window`
/// bounds the whole opening; `None` keeps trying.
pub fn open_session(ctx: &Ctx, window: Option<Duration>) -> Result<Opened, OpenError> {
    let t = &ctx.timings;
    let deadline = window.map(|w| Instant::now() + w);
    let expired = || deadline.is_some_and(|d| Instant::now() >= d);
    let nap = |d: Duration| sleep(deadline.map_or(d, |end| d.min(end.saturating_duration_since(Instant::now()))));
    let lock_path = ctx.layout.launch_lock_path(&ctx.root_id);
    let mut lock = None;
    let mut child: Option<Child> = None;
    let mut backoff = Backoff::new();
    let mut last_why = String::new();
    let mut keys = KeyCache::default();
    let mut cuts = 0u32;
    loop {
        if expired() {
            return Err(OpenError::Timeout);
        }
        let key = keys.current(&ctx.layout).map_err(OpenError::Fatal)?;
        let outcome = probe(ctx, key, deadline);
        if !matches!(outcome, Probe::Cut) {
            cuts = 0;
        }
        let why = match outcome {
            Probe::Ready(opened) => return Ok(opened),
            Probe::Fatal(why) => return Err(OpenError::Fatal(why)),
            Probe::NotYet => {
                nap(t.poll);
                continue;
            }
            Probe::Cut if cuts < t.cut_limit => {
                cuts += 1;
                if last_why != "cut" {
                    log("the daemon closed the connection before its CHALLENGE; trying again later");
                    last_why = "cut".to_string();
                }
                nap(backoff.next());
                continue;
            }
            Probe::Cut => format!("{cuts} connections in a row were closed before any CHALLENGE"),
            Probe::Mute { pid, started_at_ms } => {
                stop_silent_daemon(pid, started_at_ms);
                format!("daemon pid {pid} stayed silent")
            }
            Probe::NeedLaunch(why) => why,
        };
        if why != last_why {
            log(&format!("no usable daemon: {why}"));
            last_why = why;
        }
        if lock.is_none() {
            match launch::try_lock(&lock_path, t.lock_stale) {
                Ok(Lock::Won(l)) => lock = Some(l),
                Ok(Lock::Lost) => {
                    let span = t.loser_max_ms.saturating_sub(t.loser_min_ms);
                    nap(Duration::from_millis(t.loser_min_ms + random_below(span + 1)));
                    continue;
                }
                Err(e) => {
                    log(&format!("cannot take the launch lock {}: {e}", lock_path.display()));
                    nap(backoff.next());
                    continue;
                }
            }
        }
        if let Some(c) = child.as_mut() {
            if let Ok(Some(status)) = c.try_wait() {
                if status.code() == Some(DAEMON_UNUSABLE_EXIT) {
                    return Err(OpenError::DaemonUnusable(format!(
                        "the daemon exited with code {DAEMON_UNUSABLE_EXIT} (native addons cannot be loaded, or this node is not the one AiDex was built for); last output of {}: {}",
                        ctx.layout.daemon_log_path().display(),
                        log_tail(&ctx.layout.daemon_log_path())
                    )));
                }
                log(&format!("the daemon exited at start ({status})"));
                child = None;
                lock = None;
                nap(backoff.next());
                continue;
            }
        }
        if child.is_none() {
            match launch::spawn_daemon(&ctx.node, &ctx.entry, &ctx.layout.aidex_dir, &ctx.layout.daemon_log_path()) {
                Ok(c) => child = Some(c),
                Err(e) => {
                    log(&format!("cannot start {}: {e}", ctx.node.display()));
                    lock = None;
                    nap(backoff.next());
                    continue;
                }
            }
        }
        nap(t.poll);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_to_the_cap_with_bounded_jitter() {
        let mut b = Backoff::new();
        let mut bases = Vec::new();
        for _ in 0..8 {
            let d = b.next().as_millis() as u64;
            bases.push(d);
        }
        for (i, (got, base)) in bases.iter().zip([100u64, 200, 400, 800, 1600, 3200, 5000, 5000]).enumerate() {
            assert!(*got >= base && *got <= base + base / 4, "step {i}: {got} vs {base}");
        }
    }

    #[test]
    fn state_file_parsing() {
        let dir = std::env::temp_dir().join(format!("aidex-relay-state-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.json");
        assert!(read_state(&path).unwrap().is_none());
        std::fs::write(&path, r#"{"pid":7,"started_at_ms":9,"instance":"i","port":4242}"#).unwrap();
        let s = read_state(&path).unwrap().unwrap();
        assert_eq!((s.pid, s.started_at_ms, s.instance.as_str(), s.port), (7, 9, "i", 4242));
        std::fs::write(&path, r#"{"pid":7}"#).unwrap();
        assert!(read_state(&path).is_err());
        std::fs::write(&path, "not json").unwrap();
        assert!(read_state(&path).is_err());
    }
}
