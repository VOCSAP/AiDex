//! Shared key, mutual HMAC-SHA256 handshake, HELLO/WELCOME exchange.

use std::io::{self, ErrorKind, Read};
use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::frame;
use crate::log;
use crate::paths::Layout;

type HmacSha256 = Hmac<Sha256>;

pub const PROTO_MIN: u64 = 1;
pub const PROTO_MAX: u64 = 1;
const MAC_PREFIX: &str = "aidex-daemon-v1";
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

fn mac_message(role: &str, parts: &[&str]) -> String {
    format!("{MAC_PREFIX}|{role}|{}", parts.join("|"))
}

pub fn mac(key: &[u8], role: &str, parts: &[&str]) -> String {
    let mut m = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    m.update(mac_message(role, parts).as_bytes());
    URL_SAFE_NO_PAD.encode(m.finalize().into_bytes())
}

pub fn verify(key: &[u8], role: &str, parts: &[&str], presented: &str) -> bool {
    let Ok(bytes) = URL_SAFE_NO_PAD.decode(presented) else {
        return false;
    };
    let mut m = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    m.update(mac_message(role, parts).as_bytes());
    m.verify_slice(&bytes).is_ok()
}

/// base64url without padding of the SHA-256 of the exact payload bytes.
pub fn transcript_hash(payload: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(payload))
}

pub fn relay_mac(
    key: &[u8],
    daemon_nonce: &str,
    relay_nonce: &str,
    challenge: &[u8],
    proto_min: u64,
    proto_max: u64,
) -> String {
    mac(
        key,
        "relay",
        &[
            daemon_nonce,
            relay_nonce,
            &transcript_hash(challenge),
            &proto_min.to_string(),
            &proto_max.to_string(),
        ],
    )
}

pub fn verify_daemon_mac(
    key: &[u8],
    relay_nonce: &str,
    daemon_nonce: &str,
    challenge: &[u8],
    auth: &[u8],
    proto: u64,
    presented: &str,
) -> bool {
    verify(
        key,
        "daemon",
        &[
            relay_nonce,
            daemon_nonce,
            &transcript_hash(challenge),
            &transcript_hash(auth),
            &proto.to_string(),
        ],
        presented,
    )
}

pub fn random_bytes(n: usize) -> io::Result<Vec<u8>> {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf).map_err(|e| io::Error::other(format!("random source failed: {e}")))?;
    Ok(buf)
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 || !text.is_ascii() {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

#[cfg(unix)]
fn create_private_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
}

#[cfg(not(unix))]
fn create_private_dir(path: &Path) -> io::Result<()> {
    std::fs::create_dir_all(path)
}

#[cfg(unix)]
fn write_private(path: &Path, data: &[u8]) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(data)
}

#[cfg(windows)]
fn write_private(path: &Path, data: &[u8]) -> io::Result<()> {
    use std::io::Write;
    crate::winacl::create_private(path)?.write_all(data)
}

/// Outcome of looking at the key file.
enum Stored {
    Key(Vec<u8>),
    Missing,
    /// Readable by, or owned by, an account that must not hold the key.
    Unsafe(String),
}

const READ_ATTEMPTS: u32 = 50;

/// Another relay may replace the file while this one looks at it: the file
/// then vanishes, or is refused while its removal is pending. Such a failure
/// is retried. The content is read before and after the audit and must be the
/// same, so the verdict never belongs to a different file than the key.
fn read_key(path: &Path) -> Result<Stored, String> {
    let transient = |e: &io::Error| e.kind() == ErrorKind::PermissionDenied;
    for attempt in 1..=READ_ATTEMPTS {
        let last = attempt == READ_ATTEMPTS;
        let text = match std::fs::read_to_string(path) {
            Ok(t) => t,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Stored::Missing),
            Err(e) if transient(&e) && !last => {
                std::thread::sleep(Duration::from_millis(20));
                continue;
            }
            Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
        };
        match check_permissions(path) {
            Ok(Some(why)) => return Ok(Stored::Unsafe(why)),
            Ok(None) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Stored::Missing),
            Err(e) if transient(&e) && !last => {
                std::thread::sleep(Duration::from_millis(20));
                continue;
            }
            Err(e) => return Err(format!("cannot read the access rights of {}: {e}", path.display())),
        }
        if std::fs::read_to_string(path).ok().as_deref() != Some(text.as_str()) {
            continue;
        }
        return match hex_decode(text.trim()) {
            Some(k) if k.len() == 32 => Ok(Stored::Key(k)),
            _ => Err(format!("{} does not hold 64 hexadecimal characters", path.display())),
        };
    }
    Err(format!("{} kept changing while it was read", path.display()))
}

/// Writes a new private key under a temporary name and hard-links it to the
/// final name. A hard link fails when the target exists, so of several
/// creators only one key is ever published and the others read it.
fn publish_new_key(layout: &Layout) -> Result<(), String> {
    create_private_dir(&layout.aidex_dir)
        .map_err(|e| format!("cannot create {}: {e}", layout.aidex_dir.display()))?;
    let raw = random_bytes(32).map_err(|e| e.to_string())?;
    let tmp_name = hex_encode(&random_bytes(8).map_err(|e| e.to_string())?);
    let tmp = layout.aidex_dir.join(format!("daemon.key.{tmp_name}.tmp"));
    if let Err(e) = write_private(&tmp, hex_encode(&raw).as_bytes()) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("cannot write {}: {e}", tmp.display()));
    }
    let linked = std::fs::hard_link(&tmp, &layout.key_path);
    let _ = std::fs::remove_file(&tmp);
    match linked {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(format!("cannot publish {}: {e}", layout.key_path.display())),
    }
}

struct RegenLock(std::path::PathBuf);

impl Drop for RegenLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// A relay auditing the file holds it open for a moment, and Windows refuses
/// to remove a file in that state: the removal is retried.
fn remove_key(path: &Path) -> Result<(), String> {
    for attempt in 1..=READ_ATTEMPTS {
        match std::fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) if e.kind() == ErrorKind::PermissionDenied && attempt < READ_ATTEMPTS => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(format!("cannot remove {}: {e}", path.display())),
        }
    }
    unreachable!("the last attempt returns")
}

const REGEN_WAIT: Duration = Duration::from_secs(10);

/// Replaces a compromised key. One relay takes the exclusive regeneration
/// lock, re-reads the file under it (a rival may have replaced the key
/// already), removes it and publishes a new one; the others wait for the lock
/// to go and read the winner's key.
fn replace_key(layout: &Layout) -> Result<(), String> {
    let lock_path = layout.aidex_dir.join("daemon.key.regen");
    let deadline = Instant::now() + REGEN_WAIT;
    loop {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&lock_path) {
            Ok(_) => {
                let _guard = RegenLock(lock_path);
                if !matches!(read_key(&layout.key_path)?, Stored::Unsafe(_)) {
                    return Ok(());
                }
                remove_key(&layout.key_path)?;
                return publish_new_key(layout);
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                if Instant::now() >= deadline {
                    let _ = std::fs::remove_file(&lock_path);
                }
                std::thread::sleep(Duration::from_millis(25));
                if !lock_path.exists() {
                    return Ok(());
                }
            }
            Err(e) => return Err(format!("cannot take {}: {e}", lock_path.display())),
        }
    }
}

/// Reads the key from disk. A missing key is created. A key found readable by,
/// or owned by, another account is never kept: it is replaced by a new one,
/// since tightening its rights would not revoke a handle already open. The
/// daemon in place then refuses the new key and a new daemon is started.
pub fn load_or_create_key(layout: &Layout) -> Result<Vec<u8>, String> {
    let path = &layout.key_path;
    match read_key(path)? {
        Stored::Key(k) => return Ok(k),
        Stored::Missing => publish_new_key(layout)?,
        Stored::Unsafe(why) => {
            log(&format!("{} {why}: replacing the shared key", path.display()));
            replace_key(layout)?;
        }
    }
    match read_key(path)? {
        Stored::Key(k) => Ok(k),
        Stored::Missing => Err(format!("{} vanished after being written", path.display())),
        Stored::Unsafe(why) => Err(format!("{} {why} right after being written", path.display())),
    }
}

/// `Ok(Some(why))` when another account can read the file or owns it.
#[cfg(unix)]
fn check_permissions(path: &Path) -> io::Result<Option<String>> {
    use std::os::unix::fs::MetadataExt;
    let md = std::fs::metadata(path)?;
    if md.mode() & 0o077 != 0 {
        return Ok(Some(format!("grants rights to group or others (mode {:o})", md.mode() & 0o777)));
    }
    if md.uid() != unsafe { libc::getuid() } {
        return Ok(Some("is not owned by the current user".to_string()));
    }
    Ok(None)
}

#[cfg(windows)]
fn check_permissions(path: &Path) -> io::Result<Option<String>> {
    crate::winacl::audit(path).map(Result::err)
}

#[derive(Debug)]
pub enum AuthError {
    /// No CHALLENGE (or no WELCOME) before the deadline.
    Silent,
    /// The connection was cut before any CHALLENGE (a daemon at its limit of
    /// unauthenticated connections does that): try again later, never a reason
    /// to start another daemon.
    Cut,
    /// Not a usable daemon for this relay (wrong instance, wrong MAC, I/O
    /// error, retiring daemon): the opening treats it as a launch race.
    Refused(String),
    /// The daemon cannot serve this relay at all.
    Fatal(String),
}

fn timed_out(e: &io::Error) -> bool {
    matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut)
}

struct DeadlineReader<'a> {
    stream: &'a TcpStream,
    deadline: Instant,
}

impl Read for DeadlineReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let left = self
            .deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| io::Error::new(ErrorKind::TimedOut, "deadline reached"))?;
        self.stream.set_read_timeout(Some(left))?;
        (&mut &*self.stream).read(buf)
    }
}

fn read_before(stream: &TcpStream, deadline: Instant, max: usize) -> io::Result<(u8, Vec<u8>)> {
    frame::read_frame_max(&mut DeadlineReader { stream, deadline }, max)
}

fn failure(e: io::Error) -> AuthError {
    if timed_out(&e) {
        AuthError::Silent
    } else {
        AuthError::Refused(e.to_string())
    }
}

/// The peer closed or reset the connection (as opposed to speaking badly).
fn connection_cut(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        ErrorKind::UnexpectedEof | ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted | ErrorKind::BrokenPipe
    )
}

fn b64_decode(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text).ok()
}

/// Mutual authentication. Nothing but AUTH leaves the relay before the daemon's
/// MAC is verified, and AUTH itself is sent only when CHALLENGE carries the
/// `instance` published in the state file. An ERROR frame at this stage carries
/// no proof of its sender and is only ever "try again".
pub fn authenticate(
    stream: &mut TcpStream,
    key: &[u8],
    expected_instance: &str,
    deadline: Instant,
) -> Result<u64, AuthError> {
    stream
        .set_write_timeout(Some(WRITE_TIMEOUT))
        .map_err(|e| AuthError::Refused(format!("set timeout: {e}")))?;
    let (ty, challenge_raw) = read_before(stream, deadline, frame::PRE_AUTH_MAX_PAYLOAD)
        .map_err(|e| if connection_cut(&e) { AuthError::Cut } else { failure(e) })?;
    if ty != frame::CHALLENGE {
        return Err(AuthError::Refused(format!("expected CHALLENGE, got frame type {ty:#04x}")));
    }
    let challenge: Value = serde_json::from_slice(&challenge_raw)
        .map_err(|e| AuthError::Refused(format!("CHALLENGE is not JSON: {e}")))?;
    if challenge["instance"].as_str() != Some(expected_instance) {
        return Err(AuthError::Refused(
            "CHALLENGE instance differs from the state file".into(),
        ));
    }
    let daemon_nonce = challenge["daemon_nonce"]
        .as_str()
        .filter(|n| b64_decode(n).is_some_and(|raw| raw.len() == 32))
        .ok_or_else(|| AuthError::Refused("CHALLENGE daemon_nonce is not 32 bytes".into()))?
        .to_string();
    let relay_nonce = URL_SAFE_NO_PAD.encode(random_bytes(32).map_err(|e| AuthError::Fatal(e.to_string()))?);
    let auth_raw = json!({
        "proto_min": PROTO_MIN,
        "proto_max": PROTO_MAX,
        "relay_nonce": relay_nonce,
        "mac": relay_mac(key, &daemon_nonce, &relay_nonce, &challenge_raw, PROTO_MIN, PROTO_MAX),
    })
    .to_string()
    .into_bytes();
    frame::write_frame(stream, frame::AUTH, &auth_raw)
        .map_err(|e| AuthError::Refused(format!("send AUTH: {e}")))?;

    let (ty, ok_raw) = read_before(stream, deadline, frame::PRE_AUTH_MAX_PAYLOAD).map_err(failure)?;
    if ty != frame::AUTH_OK {
        return Err(AuthError::Refused(format!("expected AUTH_OK, got frame type {ty:#04x}")));
    }
    let ok: Value = serde_json::from_slice(&ok_raw)
        .map_err(|e| AuthError::Refused(format!("AUTH_OK is not JSON: {e}")))?;
    let proto = ok["proto"].as_u64().unwrap_or(0);
    if !verify_daemon_mac(
        key,
        &relay_nonce,
        &daemon_nonce,
        &challenge_raw,
        &auth_raw,
        proto,
        ok["mac"].as_str().unwrap_or(""),
    ) {
        return Err(AuthError::Refused(
            "the listener did not prove it knows the shared key".into(),
        ));
    }
    if !(PROTO_MIN..=PROTO_MAX).contains(&proto) {
        return Err(AuthError::Fatal(format!(
            "daemon selected protocol {proto}, this relay speaks {PROTO_MIN}..{PROTO_MAX}"
        )));
    }
    Ok(proto)
}

/// Sends HELLO and waits for WELCOME, under one absolute deadline. The
/// receive timeout is cleared on success.
pub fn exchange_hello(
    stream: &mut TcpStream,
    hello: &Value,
    deadline: Instant,
) -> Result<Value, AuthError> {
    frame::write_frame(stream, frame::HELLO, hello.to_string().as_bytes())
        .map_err(|e| AuthError::Refused(format!("send HELLO: {e}")))?;
    loop {
        let (ty, payload) = read_before(stream, deadline, frame::PRE_AUTH_MAX_PAYLOAD).map_err(failure)?;
        let body: Value = serde_json::from_slice(&payload).unwrap_or(Value::Null);
        match ty {
            frame::WELCOME => {
                stream
                    .set_read_timeout(None)
                    .map_err(|e| AuthError::Refused(format!("clear timeout: {e}")))?;
                return Ok(body);
            }
            frame::ERROR => {
                let code = body["code"].as_str().unwrap_or("unknown");
                let message = body["message"].as_str().unwrap_or("");
                return Err(match code {
                    "shutting_down" => AuthError::Refused("daemon is shutting down".into()),
                    other => AuthError::Fatal(format!("daemon answered {other}: {message}")),
                });
            }
            other => {
                return Err(AuthError::Refused(format!(
                    "expected WELCOME, got frame type {other:#04x}"
                )))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mac_vector() {
        assert_eq!(
            mac(&[0u8; 32], "relay", &["a", "b"]),
            "JB95bxJ1cSltCO4HhvsX-X2OlwChfH1qneKiEFY7aDo"
        );
    }

    #[test]
    fn verify_rejects_a_different_key_role_or_part() {
        let presented = mac(&[1u8; 32], "relay", &["a", "b"]);
        assert!(verify(&[1u8; 32], "relay", &["a", "b"], &presented));
        assert!(!verify(&[2u8; 32], "relay", &["a", "b"], &presented));
        assert!(!verify(&[1u8; 32], "daemon", &["a", "b"], &presented));
        assert!(!verify(&[1u8; 32], "relay", &["a", "c"], &presented));
        assert!(!verify(&[1u8; 32], "relay", &["a", "b"], "not base64!"));
    }

    #[test]
    fn publishing_a_key_never_overwrites_the_one_already_published() {
        let home = std::env::temp_dir().join(format!("aidex-relay-publish-{}", std::process::id()));
        let layout = Layout::under(&home);
        publish_new_key(&layout).unwrap();
        let first = std::fs::read_to_string(&layout.key_path).unwrap();
        publish_new_key(&layout).unwrap();
        assert_eq!(std::fs::read_to_string(&layout.key_path).unwrap(), first);
    }

    #[test]
    fn hex_round_trip() {
        let raw = [0u8, 15, 16, 255];
        assert_eq!(hex_decode(&hex_encode(&raw)).unwrap(), raw);
        assert!(hex_decode("abc").is_none());
        assert!(hex_decode("zz").is_none());
    }
}
