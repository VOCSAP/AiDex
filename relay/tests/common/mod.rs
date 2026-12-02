#![allow(dead_code)]

pub mod fake;

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aidex_relay::open::{Ctx, Timings};
use aidex_relay::paths::{self, Layout};
use serde_json::{json, Value};

static COUNTER: AtomicU32 = AtomicU32::new(0);

pub fn fake_daemon_exe() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake-daemon"))
}

pub fn relay_exe() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_aidex-relay"))
}

/// A throwaway home directory and code root.
pub struct Sandbox {
    pub home: PathBuf,
    pub entry: PathBuf,
    pub code_root: String,
    pub root_id: String,
    pub layout: Layout,
}

impl Sandbox {
    pub fn new(label: &str) -> Sandbox {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let base = std::env::temp_dir().join(format!("aidex-relay-it-{label}-{}-{n}", std::process::id()));
        let home = base.join("home");
        let build = base.join("code").join("build");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&build).unwrap();
        let entry = build.join("index.js");
        std::fs::write(&entry, "").unwrap();
        let code_root = paths::canonical_code_root(&entry).unwrap();
        Sandbox {
            root_id: paths::root_id(&code_root),
            layout: Layout::under(&home),
            home,
            entry,
            code_root,
        }
    }

    pub fn key(&self) -> Vec<u8> {
        aidex_relay::auth::load_or_create_key(&self.layout).unwrap()
    }

    pub fn state_path(&self) -> PathBuf {
        self.layout.state_path(&self.root_id)
    }

    pub fn ctx(&self, node: &Path, timings: Timings) -> Ctx {
        Ctx {
            layout: self.layout.clone(),
            code_root: self.code_root.clone(),
            root_id: self.root_id.clone(),
            node: node.to_path_buf(),
            entry: self.entry.clone(),
            timings,
        }
    }

    /// A fake daemon that owns the state file, with this process as its pid.
    pub fn publish(&self, fake: &fake::Fake) {
        fake.write_state(&self.state_path(), std::process::id(), fake::now_ms(), &self.code_root);
    }

    pub fn command(&self, exe: &Path) -> Command {
        let mut cmd = Command::new(exe);
        cmd.env("USERPROFILE", &self.home)
            .env("HOME", &self.home)
            .env_remove("AIDEX_TOOLS_DISABLE")
            .env_remove("AIDEX_DAEMON")
            .env_remove("FAKE_DAEMON_MODE")
            .env_remove("FAKE_STARTED_OFFSET_MS")
            .env_remove("FAKE_PUBLISH_DELAY_MS");
        cmd
    }
}

/// The relay binary under test, driven through its stdio.
pub struct Relay {
    pub child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<String>,
    pub stderr: Arc<Mutex<String>>,
    pub started: Instant,
    /// Set when the relay's stdout / stderr pipes reach end of file.
    pub stdout_closed: Arc<AtomicBool>,
    pub stderr_closed: Arc<AtomicBool>,
}

impl Relay {
    pub fn spawn(sb: &Sandbox, node: &Path, env: &[(&str, &str)]) -> Relay {
        let mut cmd = sb.command(&relay_exe());
        cmd.arg("--node").arg(node).arg("--entry").arg(&sb.entry);
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let (tx, rx) = channel();
        let stdout = child.stdout.take().unwrap();
        let stdout_closed = Arc::new(AtomicBool::new(false));
        let closed = stdout_closed.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
            closed.store(true, Ordering::SeqCst);
        });
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let sink = stderr_buf.clone();
        let stderr = child.stderr.take().unwrap();
        let stderr_closed = Arc::new(AtomicBool::new(false));
        let closed = stderr_closed.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut s = sink.lock().unwrap();
                s.push_str(&line);
                s.push('\n');
            }
            closed.store(true, Ordering::SeqCst);
        });
        let stdin = child.stdin.take();
        Relay {
            child,
            stdin,
            rx,
            stderr: stderr_buf,
            started: Instant::now(),
            stdout_closed,
            stderr_closed,
        }
    }

    pub fn send(&mut self, v: Value) {
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(stdin, "{v}").unwrap();
        stdin.flush().unwrap();
    }

    pub fn recv(&self, wait: Duration) -> Option<Value> {
        self.rx
            .recv_timeout(wait)
            .ok()
            .map(|l| serde_json::from_str(&l).unwrap_or_else(|_| panic!("stdout line is not JSON: {l}")))
    }

    /// Next response carrying `id`; other messages are skipped.
    pub fn recv_id(&self, id: i64, wait: Duration) -> Option<Value> {
        let end = Instant::now() + wait;
        while let Some(left) = end.checked_duration_since(Instant::now()) {
            let msg = self.recv(left)?;
            if msg["id"] == json!(id) {
                return Some(msg);
            }
        }
        None
    }

    pub fn close_stdin(&mut self) {
        self.stdin = None;
    }

    pub fn wait_exit(&mut self, wait: Duration) -> Option<i32> {
        let end = Instant::now() + wait;
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status.code();
            }
            if Instant::now() >= end {
                return None;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    pub fn stderr_text(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn request(id: i64, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

pub fn notification(method: &str) -> Value {
    json!({"jsonrpc": "2.0", "method": method})
}

pub fn initialize(id: i64) -> Value {
    request(id, "initialize", json!({"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t"}}))
}

pub fn wait_until(wait: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + wait;
    while Instant::now() < end {
        if cond() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    cond()
}

/// Stops the daemon process a test caused to be launched.
pub struct KillPublishedPid(pub PathBuf);

impl Drop for KillPublishedPid {
    fn drop(&mut self) {
        if let Ok(Some(state)) = aidex_relay::open::read_state(&self.0) {
            let _ = aidex_relay::proc::terminate(state.pid);
        }
    }
}
