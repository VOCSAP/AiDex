//! A daemon written from the protocol text only (section 4 of the design and
//! relay/PROTOCOL-NOTES.md). Its MAC code is deliberately independent of the
//! relay's, so a misreading of the contract shows up as a failed handshake.

#![allow(dead_code)]

use std::io::Read;
use std::net::{Ipv4Addr, Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const CHALLENGE: u8 = 0x01;
const AUTH: u8 = 0x02;
const AUTH_OK: u8 = 0x03;
const HELLO: u8 = 0x04;
const WELCOME: u8 = 0x05;
const MCP: u8 = 0x10;
const BYE: u8 = 0x12;
const PING: u8 = 0x13;
const PONG: u8 = 0x14;

#[derive(Clone)]
pub struct FakeConfig {
    pub key: Vec<u8>,
    pub instance: String,
    /// Sends AUTH_OK with a made-up MAC without checking the relay's.
    pub lenient: bool,
    /// Accepts connections and never sends CHALLENGE.
    pub mute: bool,
    /// Sends a CHALLENGE whose `instance` is not the published one.
    pub lie_about_instance: bool,
    /// Declares a CHALLENGE of 8 MiB and sends none of it.
    pub oversize_challenge: bool,
    /// Closes every connection as soon as it is accepted, before any CHALLENGE.
    pub cut_before_challenge: bool,
    /// Protocol version put in AUTH_OK and in its MAC.
    pub select_proto: u64,
}

impl FakeConfig {
    pub fn new(key: Vec<u8>) -> FakeConfig {
        FakeConfig {
            key,
            instance: B64.encode([7u8; 32]),
            lenient: false,
            mute: false,
            lie_about_instance: false,
            oversize_challenge: false,
            cut_before_challenge: false,
            select_proto: 1,
        }
    }
}

#[derive(Clone, Debug)]
pub enum Seen {
    Accepted(u64),
    Auth(u64),
    Hello(u64, Value),
    Mcp(u64, Value),
    Ping(u64),
    Bye(u64),
}

pub struct Fake {
    pub port: u16,
    pub instance: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    conns: Arc<Mutex<Vec<TcpStream>>>,
    stop: Arc<AtomicBool>,
}

fn mac(key: &[u8], role: &str, parts: &[&str]) -> String {
    let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(key).unwrap();
    m.update(format!("aidex-daemon-v1|{role}|{}", parts.join("|")).as_bytes());
    B64.encode(m.finalize().into_bytes())
}

fn hash(payload: &[u8]) -> String {
    B64.encode(Sha256::digest(payload))
}

fn write_frame(s: &mut TcpStream, ty: u8, payload: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut buf = ((payload.len() + 1) as u32).to_le_bytes().to_vec();
    buf.push(ty);
    buf.extend_from_slice(payload);
    s.write_all(&buf)
}

fn read_frame(s: &mut TcpStream) -> std::io::Result<(u8, Vec<u8>)> {
    let mut len = [0u8; 4];
    s.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    let mut body = vec![0u8; len];
    s.read_exact(&mut body)?;
    Ok((body[0], body[1..].to_vec()))
}

impl Fake {
    pub fn start(cfg: FakeConfig) -> Fake {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let fake = Fake {
            port,
            instance: cfg.instance.clone(),
            seen: Arc::default(),
            conns: Arc::default(),
            stop: Arc::default(),
        };
        let (seen, conns, stop) = (fake.seen.clone(), fake.conns.clone(), fake.stop.clone());
        thread::spawn(move || {
            let next = AtomicU64::new(0);
            while !stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        let conn = next.fetch_add(1, Ordering::SeqCst);
                        seen.lock().unwrap().push(Seen::Accepted(conn));
                        conns.lock().unwrap().push(stream.try_clone().unwrap());
                        let (cfg, seen, stop) = (cfg.clone(), seen.clone(), stop.clone());
                        thread::spawn(move || serve(stream, conn, cfg, seen, stop));
                    }
                    Err(_) => thread::sleep(Duration::from_millis(5)),
                }
            }
        });
        fake
    }

    /// Atomic write, like the daemon's.
    pub fn write_state(&self, path: &Path, pid: u32, started_at_ms: u64, code_root: &str) {
        let body = json!({
            "pid": pid, "started_at_ms": started_at_ms, "instance": self.instance,
            "port": self.port, "code_root": code_root, "build_id": "fake-build",
            "proto_min": 1, "proto_max": 1,
        });
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, body.to_string()).unwrap();
        std::fs::rename(&tmp, path).unwrap();
    }

    pub fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    pub fn accepted(&self) -> usize {
        self.seen().iter().filter(|s| matches!(s, Seen::Accepted(_))).count()
    }

    pub fn hellos(&self) -> Vec<Value> {
        self.seen()
            .into_iter()
            .filter_map(|s| if let Seen::Hello(_, v) = s { Some(v) } else { None })
            .collect()
    }

    pub fn mcp_on(&self, conn: u64) -> Vec<Value> {
        self.seen()
            .into_iter()
            .filter_map(|s| match s {
                Seen::Mcp(c, v) if c == conn => Some(v),
                _ => None,
            })
            .collect()
    }

    pub fn drop_connections(&self) {
        for c in self.conns.lock().unwrap().drain(..) {
            let _ = c.shutdown(Shutdown::Both);
        }
    }

    /// Closes the listener and every connection.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.drop_connections();
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.stop();
    }
}

fn serve(mut s: TcpStream, conn: u64, cfg: FakeConfig, seen: Arc<Mutex<Vec<Seen>>>, stop: Arc<AtomicBool>) {
    let record = |e: Seen| seen.lock().unwrap().push(e);
    if cfg.cut_before_challenge {
        let _ = s.shutdown(Shutdown::Both);
        return;
    }
    if cfg.oversize_challenge {
        use std::io::Write;
        let mut head = (8u32 * 1024 * 1024).to_le_bytes().to_vec();
        head.push(CHALLENGE);
        let _ = s.write_all(&head);
    }
    if cfg.mute || cfg.oversize_challenge {
        while !stop.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(20));
        }
        return;
    }
    let daemon_nonce = B64.encode([conn as u8 + 1; 32]);
    let shown_instance = if cfg.lie_about_instance { "someone-else".to_string() } else { cfg.instance.clone() };
    let challenge = json!({
        "proto_min": 1, "proto_max": 1, "daemon_nonce": daemon_nonce, "instance": shown_instance,
    })
    .to_string()
    .into_bytes();
    if write_frame(&mut s, CHALLENGE, &challenge).is_err() {
        return;
    }
    let Ok((AUTH, auth_raw)) = read_frame(&mut s) else { return };
    record(Seen::Auth(conn));
    let auth: Value = serde_json::from_slice(&auth_raw).unwrap_or(Value::Null);
    let relay_nonce = auth["relay_nonce"].as_str().unwrap_or("").to_string();
    let expected_relay_mac = mac(
        &cfg.key,
        "relay",
        &[&daemon_nonce, &relay_nonce, &hash(&challenge), "1", "1"],
    );
    let auth_ok = if cfg.lenient {
        json!({"proto": 1, "mac": B64.encode([0u8; 32])})
    } else {
        if auth["mac"].as_str() != Some(expected_relay_mac.as_str()) {
            return;
        }
        let daemon_mac = mac(
            &cfg.key,
            "daemon",
            &[&relay_nonce, &daemon_nonce, &hash(&challenge), &hash(&auth_raw), &cfg.select_proto.to_string()],
        );
        json!({"proto": cfg.select_proto, "mac": daemon_mac})
    };
    if write_frame(&mut s, AUTH_OK, auth_ok.to_string().as_bytes()).is_err() {
        return;
    }
    loop {
        let Ok((ty, payload)) = read_frame(&mut s) else { return };
        let body: Value = serde_json::from_slice(&payload).unwrap_or(Value::Null);
        match ty {
            HELLO => {
                record(Seen::Hello(conn, body));
                if cfg.lenient {
                    return;
                }
                let welcome = json!({"session_id": format!("s{conn}"), "build_id": "fake-build", "global_env": {}});
                if write_frame(&mut s, WELCOME, welcome.to_string().as_bytes()).is_err() {
                    return;
                }
            }
            MCP => {
                record(Seen::Mcp(conn, body.clone()));
                if let Some(reply) = answer(&body) {
                    if write_frame(&mut s, MCP, reply.to_string().as_bytes()).is_err() {
                        return;
                    }
                }
            }
            PING => {
                record(Seen::Ping(conn));
                if write_frame(&mut s, PONG, b"").is_err() {
                    return;
                }
            }
            BYE => {
                record(Seen::Bye(conn));
                return;
            }
            _ => {}
        }
    }
}

/// `tools/call` of a tool named `slow` is never answered.
fn answer(msg: &Value) -> Option<Value> {
    let id = msg.get("id").filter(|i| !i.is_null())?;
    let method = msg["method"].as_str()?;
    let result = match method {
        "initialize" => json!({"protocolVersion": "2025-03-26", "capabilities": {}, "serverInfo": {"name": "fake"}}),
        "tools/list" => json!({"tools": []}),
        "tools/call" if msg["params"]["name"] == "slow" => return None,
        _ => json!({"echo": msg["params"]}),
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

pub fn state_path_for(home: &Path, root_id: &str) -> PathBuf {
    home.join(".aidex").join("daemon").join(format!("{root_id}.json"))
}
