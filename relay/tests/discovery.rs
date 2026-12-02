mod common;

use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::process::Stdio;
use std::time::{Duration, Instant};

use aidex_relay::open::{open_session, probe, OpenError, Probe, Timings};
use aidex_relay::proc;
use common::fake::{now_ms, Fake, FakeConfig};
use common::{fake_daemon_exe, wait_until, Sandbox};
use serde_json::json;

const NO_NODE: &str = "aidex-relay-test-no-such-node";

fn closed_port() -> u16 {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.local_addr().unwrap().port()
}

fn write_state(sb: &Sandbox, pid: u32, port: u16, started_at_ms: u64) {
    let dir = sb.layout.daemon_dir.clone();
    std::fs::create_dir_all(&dir).unwrap();
    let body = json!({
        "pid": pid, "started_at_ms": started_at_ms, "instance": "i", "port": port,
        "code_root": sb.code_root, "build_id": "b", "proto_min": 1, "proto_max": 1,
    });
    std::fs::write(sb.state_path(), body.to_string()).unwrap();
}

fn dead_pid(sb: &Sandbox) -> u32 {
    let mut child = sb
        .command(&fake_daemon_exe())
        .args(["entry", "daemon", "run"])
        .env("FAKE_DAEMON_MODE", "exit")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    child.wait().unwrap();
    pid
}

#[test]
fn absent_state_file_needs_a_launch_and_connects_to_nothing() {
    let sb = Sandbox::new("d-absent");
    let ctx = sb.ctx(NO_NODE.as_ref(), Timings::default());
    let started = Instant::now();
    let result = probe(&ctx, &sb.key(), None);
    assert!(matches!(result, Probe::NeedLaunch(ref why) if why.contains("no state file")));
    assert!(started.elapsed() < Duration::from_millis(100), "took {:?}", started.elapsed());
}

#[test]
fn closed_port_of_a_live_pid_fails_within_the_connect_delay_not_the_two_second_default() {
    let sb = Sandbox::new("d-closed");
    let port = closed_port();
    write_state(&sb, std::process::id(), port, now_ms());
    let ctx = sb.ctx(NO_NODE.as_ref(), Timings::default());

    let started = Instant::now();
    let result = probe(&ctx, &sb.key(), None);
    let bounded = started.elapsed();
    assert!(matches!(result, Probe::NeedLaunch(ref why) if why.contains("refuses connections")));

    let plain_started = Instant::now();
    let plain = TcpStream::connect((Ipv4Addr::LOCALHOST, port));
    let plain_elapsed = plain_started.elapsed();
    assert!(plain.is_err());
    eprintln!("closed loopback port: probe {bounded:?}, std TcpStream::connect {plain_elapsed:?}");

    assert!(bounded < Duration::from_millis(1000), "probe took {bounded:?}");
}

#[test]
fn connection_cut_before_any_challenge_is_retried_and_never_starts_a_daemon() {
    let sb = Sandbox::new("d-cut");
    let mut cfg = FakeConfig::new(sb.key());
    cfg.cut_before_challenge = true;
    let fake = Fake::start(cfg);
    sb.publish(&fake);
    let ctx = sb.ctx(NO_NODE.as_ref(), Timings::default());
    assert!(matches!(probe(&ctx, &sb.key(), None), Probe::Cut));

    let result = open_session(&ctx, Some(Duration::from_millis(1500)));
    assert!(matches!(result, Err(OpenError::Timeout)));
    assert!(fake.accepted() >= 3, "the opening did not try again: {} connections", fake.accepted());
    assert!(
        !sb.layout.daemon_log_path().exists(),
        "a daemon was started because a connection was cut before its CHALLENGE"
    );
}

#[test]
fn many_consecutive_cuts_before_any_challenge_end_in_a_launch_attempt() {
    let sb = Sandbox::new("d-cut-limit");
    let mut cfg = FakeConfig::new(sb.key());
    cfg.cut_before_challenge = true;
    let fake = Fake::start(cfg);
    sb.publish(&fake);
    let timings = Timings { cut_limit: 3, ..Timings::default() };
    let ctx = sb.ctx(NO_NODE.as_ref(), timings);
    let result = open_session(&ctx, Some(Duration::from_secs(4)));
    assert!(matches!(result, Err(OpenError::Timeout)));
    assert!(
        sb.layout.daemon_log_path().exists(),
        "no daemon was started after {} connections cut before any CHALLENGE",
        fake.accepted()
    );
}

#[test]
fn dead_pid_is_never_connected_to() {
    let sb = Sandbox::new("d-deadpid");
    let fake = Fake::start(FakeConfig::new(sb.key()));
    write_state(&sb, dead_pid(&sb), fake.port, now_ms());
    let ctx = sb.ctx(NO_NODE.as_ref(), Timings::default());
    let result = probe(&ctx, &sb.key(), None);
    assert!(matches!(result, Probe::NeedLaunch(ref why) if why.contains("is dead")));
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(fake.accepted(), 0, "a connection was made to a daemon whose pid is dead");
}

#[test]
fn oversized_challenge_is_refused_on_its_header_without_waiting_for_the_body() {
    let sb = Sandbox::new("d-oversize");
    let mut cfg = FakeConfig::new(sb.key());
    cfg.oversize_challenge = true;
    let fake = Fake::start(cfg);
    sb.publish(&fake);
    let ctx = sb.ctx(NO_NODE.as_ref(), Timings { mute: Duration::from_millis(1500), ..Timings::default() });
    let started = Instant::now();
    let result = probe(&ctx, &sb.key(), None);
    assert!(
        matches!(result, Probe::NeedLaunch(ref why) if why.contains("frame length")),
        "unexpected outcome"
    );
    assert!(started.elapsed() < Duration::from_millis(1000), "waited {:?} for a body it should have refused", started.elapsed());
}

/// Kills and reaps the child on drop, so a failed assertion leaks no daemon.
struct Reaped(std::process::Child);

impl Drop for Reaped {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn spawn_mute(sb: &Sandbox, offset_ms: i64) -> Reaped {
    let child = sb
        .command(&fake_daemon_exe())
        .arg(&sb.entry)
        .args(["daemon", "run"])
        .env("FAKE_DAEMON_MODE", "mute")
        .env("FAKE_STARTED_OFFSET_MS", offset_ms.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let child = Reaped(child);
    assert!(wait_until(Duration::from_secs(10), || sb.state_path().exists()), "mute daemon never published");
    child
}

fn mute_timings() -> Timings {
    Timings { mute: Duration::from_millis(400), ..Timings::default() }
}

#[test]
fn silent_daemon_is_stopped_when_its_start_time_matches_the_state_file() {
    let sb = Sandbox::new("d-mute-kill");
    let child = spawn_mute(&sb, 0);
    let pid = child.0.id();
    let ctx = sb.ctx(NO_NODE.as_ref(), mute_timings());
    let result = open_session(&ctx, Some(Duration::from_millis(2500)));
    assert!(matches!(result, Err(OpenError::Timeout)));
    assert!(wait_until(Duration::from_secs(3), || !proc::is_alive(pid)), "silent daemon still running");
}

#[test]
fn silent_daemon_with_a_different_start_time_is_left_alone() {
    let sb = Sandbox::new("d-mute-spare");
    let child = spawn_mute(&sb, -60_000);
    let pid = child.0.id();
    let ctx = sb.ctx(NO_NODE.as_ref(), mute_timings());
    let result = open_session(&ctx, Some(Duration::from_millis(2500)));
    assert!(matches!(result, Err(OpenError::Timeout)));
    assert!(proc::is_alive(pid), "a pid whose start time does not match the state file was stopped");
}

#[test]
fn concurrent_creation_of_the_key_yields_one_key() {
    for round in 0..30 {
        let sb = Sandbox::new(&format!("d-keyrace-{round}"));
        let layout = sb.layout.clone();
        let start = std::sync::Arc::new(std::sync::Barrier::new(8));
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let layout = layout.clone();
                let start = start.clone();
                std::thread::spawn(move || {
                    start.wait();
                    aidex_relay::auth::load_or_create_key(&layout)
                })
            })
            .collect();
        let keys: Vec<_> = handles.into_iter().map(|h| h.join().unwrap().expect("key")).collect();
        assert!(
            keys.iter().all(|k| k.len() == 32 && *k == keys[0]),
            "round {round}: racing creators saw different keys"
        );
        let leftovers = std::fs::read_dir(&layout.aidex_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0);
    }
}

/// A key file that another account could read: inherited rights on Windows,
/// mode 0644 on Unix.
fn write_compromised_key(sb: &Sandbox, hex: &str) {
    std::fs::create_dir_all(&sb.layout.aidex_dir).unwrap();
    let staged = sb.layout.aidex_dir.join("compromised.staged");
    std::fs::write(&staged, hex).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o644)).unwrap();
    }
    // Renaming over the key was refused for a second or more on Windows in
    // about 5 percent of runs while the file could be read and removed, so the
    // old file is removed first.
    for attempt in 1..=100 {
        let _ = std::fs::remove_file(&sb.layout.key_path);
        match std::fs::rename(&staged, &sb.layout.key_path) {
            Ok(()) => return,
            Err(_) if attempt < 100 => std::thread::sleep(Duration::from_millis(10)),
            Err(e) => panic!("cannot stage the compromised key: {e}"),
        }
    }
}

fn key_is_private(sb: &Sandbox) -> bool {
    #[cfg(windows)]
    {
        aidex_relay::winacl::audit(&sb.layout.key_path).unwrap().is_ok()
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(&sb.layout.key_path).unwrap().mode() & 0o077 == 0
    }
}

#[test]
fn key_readable_by_others_is_replaced_never_kept() {
    let sb = Sandbox::new("d-dacl");
    write_compromised_key(&sb, &"00".repeat(32));
    assert!(!key_is_private(&sb), "the fixture should start open");
    let key = aidex_relay::auth::load_or_create_key(&sb.layout).expect("key");
    assert_ne!(key, vec![0u8; 32], "the compromised key value was reused");
    assert_ne!(
        std::fs::read_to_string(&sb.layout.key_path).unwrap().trim(),
        "00".repeat(32)
    );
    assert!(key_is_private(&sb));
}

#[test]
fn racing_relays_that_find_a_compromised_key_leave_exactly_one_new_key() {
    let sb = Sandbox::new("d-regen-race");
    write_compromised_key(&sb, &"00".repeat(32));
    let layout = sb.layout.clone();
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let layout = layout.clone();
            std::thread::spawn(move || aidex_relay::auth::load_or_create_key(&layout))
        })
        .collect();
    let keys: Vec<_> = handles.into_iter().map(|h| h.join().unwrap().expect("key")).collect();
    assert!(keys.iter().all(|k| *k == keys[0]), "two keys are in circulation");
    assert_ne!(keys[0], vec![0u8; 32]);
    assert_eq!(
        std::fs::read_to_string(&sb.layout.key_path).unwrap().trim().len(),
        64,
        "the file on disk is not the key that was returned"
    );
    let on_disk = aidex_relay::auth::load_or_create_key(&layout).unwrap();
    assert_eq!(on_disk, keys[0]);
    assert!(key_is_private(&sb));
    let leftovers = std::fs::read_dir(&layout.aidex_dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.ends_with(".tmp") || name.ends_with(".regen")
        })
        .count();
    assert_eq!(leftovers, 0);
}

#[test]
fn key_is_read_from_disk_at_each_session_opening() {
    let sb = Sandbox::new("d-reread");
    let first = Fake::start(FakeConfig::new(sb.key()));
    sb.publish(&first);
    let ctx = sb.ctx(NO_NODE.as_ref(), Timings::default());
    assert!(open_session(&ctx, Some(Duration::from_secs(5))).is_ok());
    first.stop();

    write_compromised_key(&sb, &"00".repeat(32));
    let replaced = aidex_relay::auth::load_or_create_key(&sb.layout).unwrap();
    let second = Fake::start(FakeConfig::new(replaced));
    sb.publish(&second);
    assert!(
        open_session(&ctx, Some(Duration::from_secs(5))).is_ok(),
        "the second opening did not use the key now on disk"
    );
}

#[test]
fn key_replaced_while_a_session_is_being_opened_is_picked_up() {
    let sb = Sandbox::new("d-reread-loop");
    let old_key = sb.key();
    let ctx = sb.ctx(NO_NODE.as_ref(), Timings::default());
    let opening = {
        let ctx = ctx.clone();
        std::thread::spawn(move || open_session(&ctx, Some(Duration::from_secs(8))).is_ok())
    };
    std::thread::sleep(Duration::from_millis(600));
    write_compromised_key(&sb, &"00".repeat(32));
    let new_key = aidex_relay::auth::load_or_create_key(&sb.layout).unwrap();
    assert_ne!(new_key, old_key);
    let daemon = Fake::start(FakeConfig::new(new_key));
    sb.publish(&daemon);
    assert!(opening.join().unwrap(), "the opening kept using the key it read first");
}

#[cfg(windows)]
#[test]
fn key_owned_by_another_account_is_judged_unsafe() {
    let sb = Sandbox::new("d-owner");
    sb.key();
    let own = aidex_relay::winacl::current_user_sid().unwrap();
    assert!(aidex_relay::winacl::audit_as(&sb.layout.key_path, &own).unwrap().is_ok());
    let verdict = aidex_relay::winacl::audit_as(&sb.layout.key_path, "S-1-5-21-111-222-333-1001").unwrap();
    assert!(verdict.is_err_and(|why| why.contains("is owned by")), "a foreign owner went unnoticed");
}

#[cfg(windows)]
#[test]
fn key_descriptor_names_the_user_as_owner() {
    let sddl = aidex_relay::winacl::sddl_for("S-1-5-21-111-222-333-1001");
    assert!(sddl.starts_with("O:S-1-5-21-111-222-333-1001D:PAI("), "{sddl}");
}

#[cfg(windows)]
#[test]
fn freshly_created_key_has_a_protected_access_list() {
    let sb = Sandbox::new("d-dacl-new");
    sb.key();
    assert!(aidex_relay::winacl::audit(&sb.layout.key_path).unwrap().is_ok());
}
