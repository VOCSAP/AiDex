mod common;

use std::time::Duration;

use common::fake::{now_ms, Fake, FakeConfig, Seen};
use common::{
    fake_daemon_exe, initialize, notification, request, wait_until, KillPublishedPid, Relay, Sandbox,
};
use serde_json::json;

const WAIT: Duration = Duration::from_secs(8);
const NO_NODE: &str = "aidex-relay-test-no-such-node";

fn started_fake(sb: &Sandbox) -> Fake {
    let fake = Fake::start(FakeConfig::new(sb.key()));
    sb.publish(&fake);
    fake
}

#[test]
fn nominal_session_authenticates_before_forwarding_anything() {
    let sb = Sandbox::new("nominal");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[]);
    relay.send(initialize(1));
    relay.send(request(2, "tools/list", json!({})));
    relay.send(request(3, "tools/call", json!({"name": "echo", "arguments": {"a": 1}})));

    let first = relay.recv_id(1, WAIT).expect("initialize response");
    assert_eq!(first["result"]["serverInfo"]["name"], "fake");
    assert!(relay.recv_id(2, WAIT).expect("tools/list response")["result"]["tools"].is_array());
    assert_eq!(relay.recv_id(3, WAIT).expect("echo response")["result"]["echo"]["arguments"]["a"], 1);

    let seen = fake.seen();
    let hello_at = seen.iter().position(|s| matches!(s, Seen::Hello(..))).expect("HELLO seen");
    let first_mcp = seen.iter().position(|s| matches!(s, Seen::Mcp(..))).expect("MCP seen");
    assert!(hello_at < first_mcp, "an MCP frame went out before HELLO: {seen:?}");

    let hello = &fake.hellos()[0];
    assert_eq!(hello["proto"], 1);
    assert_eq!(hello["code_root"], sb.code_root);
    assert_eq!(hello["pid"], relay.child.id());
    assert!(hello["cwd"].as_str().is_some_and(|c| !c.is_empty()));
    assert!(hello["tools_disable"].is_null());
}

#[test]
fn hello_carries_an_empty_tools_disable_distinct_from_an_absent_one() {
    let sb = Sandbox::new("toolsdisable");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[("AIDEX_TOOLS_DISABLE", "")]);
    relay.send(initialize(1));
    relay.recv_id(1, WAIT).expect("initialize response");
    assert_eq!(fake.hellos()[0]["tools_disable"], json!(""));
}

#[test]
fn absent_daemon_is_launched_detached_and_then_served() {
    let sb = Sandbox::new("launch");
    let _cleanup = KillPublishedPid(sb.state_path());
    let mut relay = Relay::spawn(&sb, &fake_daemon_exe(), &[("AIDEX_RELAY_WELCOME_MS", "15000")]);
    relay.send(initialize(1));
    let reply = relay.recv_id(1, Duration::from_secs(20)).expect("initialize response");
    assert_eq!(
        reply["result"]["serverInfo"]["name"],
        "fake",
        "served by the launched daemon, not the direct server; relay stderr:\n{}",
        relay.stderr_text()
    );
    assert!(sb.state_path().exists());
    assert!(
        !sb.layout.launch_lock_path(&sb.root_id).exists(),
        "the launch lock must be released once the session is open"
    );
}

#[test]
fn slow_daemon_start_is_awaited_by_the_launch_winner() {
    let sb = Sandbox::new("slow-winner");
    let _cleanup = KillPublishedPid(sb.state_path());
    let mut relay = Relay::spawn(
        &sb,
        &fake_daemon_exe(),
        &[("FAKE_PUBLISH_DELAY_MS", "800"), ("AIDEX_RELAY_WELCOME_MS", "15000")],
    );
    relay.send(initialize(1));
    let reply = relay.recv_id(1, Duration::from_secs(20)).expect("initialize response");
    assert_eq!(reply["result"]["serverInfo"]["name"], "fake", "relay stderr:\n{}", relay.stderr_text());
    assert!(relay.started.elapsed() >= Duration::from_millis(700));
}

#[test]
fn launch_race_loser_keeps_reading_the_state_file_until_the_daemon_publishes() {
    let sb = Sandbox::new("slow-loser");
    let _cleanup = KillPublishedPid(sb.state_path());
    std::fs::create_dir_all(&sb.layout.daemon_dir).unwrap();
    let lock = sb.layout.launch_lock_path(&sb.root_id);
    std::fs::write(&lock, std::process::id().to_string()).unwrap();
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[("AIDEX_RELAY_WELCOME_MS", "15000")]);
    relay.send(initialize(1));
    std::thread::sleep(Duration::from_millis(300));
    let mut daemon = sb
        .command(&fake_daemon_exe())
        .arg(&sb.entry)
        .args(["daemon", "run"])
        .env("FAKE_PUBLISH_DELAY_MS", "900")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let reply = relay.recv_id(1, Duration::from_secs(20));
    let _ = daemon.kill();
    let _ = daemon.wait();
    let reply = reply.unwrap_or_else(|| panic!("no response; relay stderr:\n{}", relay.stderr_text()));
    assert_eq!(reply["result"]["serverInfo"]["name"], "fake", "relay stderr:\n{}", relay.stderr_text());
    assert!(lock.exists(), "a loser must leave the winner's lock alone");
}

#[test]
fn launched_daemon_does_not_keep_the_relay_stdio_pipes_open() {
    let sb = Sandbox::new("pipes");
    let _cleanup = KillPublishedPid(sb.state_path());
    let mut relay = Relay::spawn(&sb, &fake_daemon_exe(), &[("AIDEX_RELAY_WELCOME_MS", "15000")]);
    relay.send(initialize(1));
    let reply = relay.recv_id(1, Duration::from_secs(20)).expect("initialize response");
    assert_eq!(reply["result"]["serverInfo"]["name"], "fake");
    relay.close_stdin();
    assert_eq!(relay.wait_exit(WAIT), Some(0));

    let state = aidex_relay::open::read_state(&sb.state_path()).unwrap().expect("state file");
    assert!(aidex_relay::proc::is_alive(state.pid), "the daemon must outlive the relay");
    assert!(
        wait_until(Duration::from_secs(5), || relay.stdout_closed.load(std::sync::atomic::Ordering::SeqCst)),
        "stdout never reached EOF: the daemon holds the pipe of the session that started it"
    );
    assert!(
        wait_until(Duration::from_secs(5), || relay.stderr_closed.load(std::sync::atomic::Ordering::SeqCst)),
        "stderr never reached EOF: the daemon holds the pipe of the session that started it"
    );
}

#[test]
fn daemon_exiting_with_code_3_gets_an_immediate_fallback_and_a_logged_cause() {
    let sb = Sandbox::new("code3");
    let mut relay = Relay::spawn(
        &sb,
        &fake_daemon_exe(),
        &[("FAKE_DAEMON_MODE", "exit"), ("AIDEX_RELAY_WELCOME_MS", "20000")],
    );
    relay.send(initialize(1));
    let reply = relay.recv_id(1, WAIT).expect("response from the direct server");
    assert_eq!(reply["result"]["direct"], true);
    assert!(relay.started.elapsed() < Duration::from_secs(5), "waited {:?}", relay.started.elapsed());
    let stderr = relay.stderr_text();
    assert!(stderr.contains("exited with code 3"), "{stderr}");
    assert!(stderr.contains("cannot load the native addons"), "the daemon's own output is missing: {stderr}");
    assert_eq!(stderr.matches("the daemon exited at start").count(), 0, "the daemon was started again");
}

#[test]
fn daemon_that_crashes_with_another_code_is_started_again_until_the_window_ends() {
    let sb = Sandbox::new("fallback");
    let mut relay = Relay::spawn(
        &sb,
        &fake_daemon_exe(),
        &[("FAKE_DAEMON_MODE", "crash"), ("AIDEX_RELAY_WELCOME_MS", "1500")],
    );
    relay.send(initialize(1));
    let reply = relay.recv_id(1, WAIT).expect("response from the direct server");
    assert_eq!(reply["result"]["direct"], true);
    assert!(relay.started.elapsed() >= Duration::from_millis(1400), "fell back before the window ended");
    assert!(relay.stderr_text().contains("the daemon exited at start"));
}

#[test]
fn aidex_daemon_off_goes_straight_to_the_direct_server() {
    let sb = Sandbox::new("off");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, &fake_daemon_exe(), &[("AIDEX_DAEMON", "off")]);
    relay.send(initialize(1));
    assert_eq!(relay.recv_id(1, WAIT).expect("direct response")["result"]["direct"], true);
    assert_eq!(fake.accepted(), 0, "the daemon must not be contacted when AIDEX_DAEMON=off");
}

fn fallback_relay(sb: &Sandbox) -> Relay {
    Relay::spawn(
        sb,
        &fake_daemon_exe(),
        &[("FAKE_DAEMON_MODE", "exit"), ("AIDEX_RELAY_WELCOME_MS", "1200")],
    )
}

#[test]
fn listener_that_cannot_prove_the_key_never_receives_hello() {
    let sb = Sandbox::new("forged");
    let mut cfg = FakeConfig::new(sb.key());
    cfg.lenient = true;
    let fake = Fake::start(cfg);
    sb.publish(&fake);
    let mut relay = fallback_relay(&sb);
    relay.send(initialize(1));
    assert_eq!(relay.recv_id(1, WAIT).expect("fallback response")["result"]["direct"], true);
    assert!(fake.seen().iter().any(|s| matches!(s, Seen::Auth(_))), "the handshake must have started");
    assert!(fake.hellos().is_empty(), "HELLO reached a listener that did not prove the key");
}

#[test]
fn daemon_selecting_an_unsupported_protocol_gets_no_hello() {
    let sb = Sandbox::new("proto");
    let mut cfg = FakeConfig::new(sb.key());
    cfg.select_proto = 2;
    let fake = Fake::start(cfg);
    sb.publish(&fake);
    let mut relay = fallback_relay(&sb);
    relay.send(initialize(1));
    assert_eq!(relay.recv_id(1, WAIT).expect("fallback response")["result"]["direct"], true);
    assert!(fake.seen().iter().any(|s| matches!(s, Seen::Auth(_))));
    assert!(fake.hellos().is_empty(), "HELLO was sent after the daemon selected protocol 2");
}

#[test]
fn daemon_holding_another_key_is_refused() {
    let sb = Sandbox::new("otherkey");
    sb.key();
    let fake = Fake::start(FakeConfig::new(vec![9u8; 32]));
    sb.publish(&fake);
    let mut relay = fallback_relay(&sb);
    relay.send(initialize(1));
    assert_eq!(relay.recv_id(1, WAIT).expect("fallback response")["result"]["direct"], true);
    assert!(fake.hellos().is_empty());
}

#[test]
fn challenge_with_a_foreign_instance_gets_no_auth_frame() {
    let sb = Sandbox::new("instance");
    let mut cfg = FakeConfig::new(sb.key());
    cfg.lie_about_instance = true;
    let fake = Fake::start(cfg);
    sb.publish(&fake);
    let mut relay = fallback_relay(&sb);
    relay.send(initialize(1));
    assert_eq!(relay.recv_id(1, WAIT).expect("fallback response")["result"]["direct"], true);
    assert!(fake.accepted() >= 1);
    assert!(
        !fake.seen().iter().any(|s| matches!(s, Seen::Auth(_))),
        "AUTH was sent to a daemon whose instance differs from the state file"
    );
}

#[test]
fn reconnection_replays_initialize_and_keeps_the_in_flight_call_unreplayed() {
    let sb = Sandbox::new("reconnect");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[]);
    relay.send(initialize(1));
    relay.recv_id(1, WAIT).expect("initialize response");
    relay.send(notification("notifications/initialized"));
    relay.send(request(5, "tools/call", json!({"name": "slow"})));
    assert!(wait_until(WAIT, || fake.mcp_on(0).iter().any(|m| m["id"] == 5)), "slow call never arrived");

    fake.drop_connections();
    let lost = relay.recv_id(5, WAIT).expect("error for the call in flight");
    assert!(lost["error"]["message"].as_str().unwrap().contains("may or may not have been executed"));

    relay.send(request(6, "tools/list", json!({})));
    assert!(relay.recv_id(6, WAIT).expect("response after reconnection")["result"]["tools"].is_array());

    let on_new = fake.mcp_on(1);
    let methods: Vec<_> = on_new.iter().map(|m| m["method"].as_str().unwrap_or("?").to_string()).collect();
    assert_eq!(methods, ["initialize", "notifications/initialized", "tools/list"], "{on_new:?}");
    let replay_id = on_new[0]["id"].as_str().expect("replayed initialize carries a string id");
    assert!(replay_id.starts_with("aidex-relay-replay-"));
    assert!(
        !on_new.iter().any(|m| m["params"]["name"] == "slow"),
        "the call that was in flight was sent again"
    );
    assert!(relay.recv(Duration::from_millis(400)).is_none(), "the replay response leaked to the client");
    assert_eq!(fake.hellos().len(), 2);
}

#[test]
fn call_not_yet_transmitted_gets_a_not_executed_error_after_the_queue_delay() {
    let sb = Sandbox::new("queue-ttl");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[("AIDEX_RELAY_QUEUE_MS", "700")]);
    relay.send(initialize(1));
    relay.recv_id(1, WAIT).expect("initialize response");
    fake.stop();
    std::thread::sleep(Duration::from_millis(300));

    let sent_at = std::time::Instant::now();
    relay.send(request(9, "tools/list", json!({})));
    let reply = relay.recv_id(9, WAIT).expect("error for the queued call");
    assert!(reply["error"]["message"].as_str().unwrap().contains("NOT executed"));
    assert!(sent_at.elapsed() >= Duration::from_millis(600), "answered before the queue delay: {:?}", sent_at.elapsed());
}

#[test]
fn queue_holds_at_most_64_calls() {
    let sb = Sandbox::new("queue-cap");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[]);
    relay.send(initialize(1));
    relay.recv_id(1, WAIT).expect("initialize response");
    fake.stop();
    std::thread::sleep(Duration::from_millis(400));

    for id in 100..170 {
        relay.send(request(id, "tools/list", json!({})));
    }
    let mut rejected = Vec::new();
    while let Some(msg) = relay.recv(Duration::from_millis(1500)) {
        assert!(msg["error"]["message"].as_str().unwrap().contains("NOT executed"), "{msg}");
        rejected.push(msg["id"].as_i64().unwrap());
    }
    rejected.sort();
    assert_eq!(rejected, (164..170).collect::<Vec<_>>());
}

fn padded_call(id: i64, pad_len: usize) -> serde_json::Value {
    request(id, "tools/call", json!({"name": "echo", "pad": "x".repeat(pad_len)}))
}

#[test]
fn oversized_line_gets_an_immediate_error_and_leaves_the_connection_alone() {
    let sb = Sandbox::new("oversize");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[]);
    relay.send(initialize(1));
    relay.recv_id(1, WAIT).expect("initialize response");
    relay.send(request(5, "tools/call", json!({"name": "slow"})));
    assert!(wait_until(WAIT, || fake.mcp_on(0).iter().any(|m| m["id"] == 5)));

    relay.send(padded_call(7, aidex_relay::frame::MAX_PAYLOAD));
    let refusal = relay.recv_id(7, WAIT).expect("error for the oversized request");
    assert!(refusal["error"]["message"].as_str().unwrap().contains("exceeds"), "{refusal}");
    assert!(relay.recv(Duration::from_millis(500)).is_none(), "an in-flight call was reported lost");

    relay.send(request(8, "tools/list", json!({})));
    assert!(relay.recv_id(8, WAIT).expect("later call")["result"]["tools"].is_array());
    assert_eq!(fake.accepted(), 1, "the connection was dropped and reopened");
    assert_eq!(fake.hellos().len(), 1);
}

#[test]
fn closing_stdin_ends_the_relay_and_tells_the_daemon() {
    let sb = Sandbox::new("bye");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[]);
    relay.send(initialize(1));
    relay.recv_id(1, WAIT).expect("initialize response");
    relay.close_stdin();
    assert_eq!(relay.wait_exit(WAIT), Some(0));
    assert!(wait_until(WAIT, || fake.seen().iter().any(|s| matches!(s, Seen::Bye(_)))));
}

#[test]
fn ping_is_sent_while_the_session_is_idle() {
    let sb = Sandbox::new("ping");
    let fake = started_fake(&sb);
    let mut relay = Relay::spawn(&sb, NO_NODE.as_ref(), &[("AIDEX_RELAY_PING_MS", "200")]);
    relay.send(initialize(1));
    relay.recv_id(1, WAIT).expect("initialize response");
    assert!(wait_until(WAIT, || fake.seen().iter().any(|s| matches!(s, Seen::Ping(_)))));
    let _ = now_ms();
}
