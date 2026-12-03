use aidex_relay::auth::{relay_mac, transcript_hash, verify_daemon_mac};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::Value;

fn vectors() -> Value {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors/auth-v1.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

fn raw(v: &Value, name: &str) -> Vec<u8> {
    STANDARD.decode(v[name].as_str().unwrap()).unwrap()
}

fn key(v: &Value, name: &str) -> Vec<u8> {
    let hex = v[name].as_str().unwrap();
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

#[test]
fn relay_and_daemon_macs_match_the_published_vectors() {
    let v = vectors();
    let key = key(&v, "key_hex");
    let challenge = raw(&v, "challenge_b64");
    let auth = raw(&v, "auth_b64");
    let daemon_nonce = v["daemon_nonce"].as_str().unwrap();
    let relay_nonce = v["relay_nonce"].as_str().unwrap();

    assert_eq!(transcript_hash(&challenge), v["challenge_hash"]);
    assert_eq!(transcript_hash(&auth), v["auth_hash"]);
    assert_eq!(relay_mac(&key, daemon_nonce, relay_nonce, &challenge, 1, 1), v["relay_mac"]);
    assert!(verify_daemon_mac(&key, relay_nonce, daemon_nonce, &challenge, &auth, 1, v["daemon_mac"].as_str().unwrap()));
}

#[test]
fn the_auth_payload_carries_the_relay_mac_of_the_vectors() {
    let v = vectors();
    let auth: Value = serde_json::from_slice(&raw(&v, "auth_b64")).unwrap();
    assert_eq!(auth["mac"], v["relay_mac"]);
    assert_eq!(auth["relay_nonce"], v["relay_nonce"]);
}

#[test]
fn wrong_key_changes_both_macs() {
    let v = vectors();
    let wrong = key(&v, "wrong_key_hex");
    let challenge = raw(&v, "challenge_b64");
    let auth = raw(&v, "auth_b64");
    let daemon_nonce = v["daemon_nonce"].as_str().unwrap();
    let relay_nonce = v["relay_nonce"].as_str().unwrap();

    assert_ne!(relay_mac(&wrong, daemon_nonce, relay_nonce, &challenge, 1, 1), v["relay_mac"]);
    assert_eq!(relay_mac(&wrong, daemon_nonce, relay_nonce, &challenge, 1, 1), v["relay_mac_wrong_key"]);
    assert!(!verify_daemon_mac(&wrong, relay_nonce, daemon_nonce, &challenge, &auth, 1, v["daemon_mac"].as_str().unwrap()));
    assert!(verify_daemon_mac(&wrong, relay_nonce, daemon_nonce, &challenge, &auth, 1, v["daemon_mac_wrong_key"].as_str().unwrap()));
}

#[test]
fn any_changed_input_changes_the_daemon_mac() {
    let v = vectors();
    let key = key(&v, "key_hex");
    let challenge = raw(&v, "challenge_b64");
    let auth = raw(&v, "auth_b64");
    let daemon_nonce = v["daemon_nonce"].as_str().unwrap();
    let relay_nonce = v["relay_nonce"].as_str().unwrap();
    let good = v["daemon_mac"].as_str().unwrap();

    let mut other_auth = auth.clone();
    other_auth.push(b' ');
    assert!(!verify_daemon_mac(&key, relay_nonce, daemon_nonce, &challenge, &other_auth, 1, good));
    let mut other_challenge = challenge.clone();
    other_challenge.push(b' ');
    assert!(!verify_daemon_mac(&key, relay_nonce, daemon_nonce, &other_challenge, &auth, 1, good));
    assert!(!verify_daemon_mac(&key, relay_nonce, daemon_nonce, &challenge, &auth, 2, good));
    assert!(!verify_daemon_mac(&key, daemon_nonce, relay_nonce, &challenge, &auth, 1, good));
}
