//! Test double launched by the integration tests in place of
//! `node build/index.js`. With `<entry> daemon run` it is a daemon
//! (`FAKE_DAEMON_MODE`: `ok`, `exit` for exit code 3, `crash` for exit code 1,
//! `mute`; `FAKE_STARTED_OFFSET_MS` skews the published start time and
//! `FAKE_PUBLISH_DELAY_MS` delays it). With `<entry>` alone it is a direct server that
//! answers every request with `{"direct":true}`.

#[path = "../../tests/common/fake.rs"]
#[allow(dead_code)]
mod fake;

use std::io::BufRead;
use std::path::Path;

use aidex_relay::paths::{canonical_code_root, home_dir, root_id, Layout};
use serde_json::{json, Value};

fn serve_daemon(entry: &Path) -> i32 {
    let mode = std::env::var("FAKE_DAEMON_MODE").unwrap_or_else(|_| "ok".into());
    match mode.as_str() {
        "exit" => {
            eprintln!("fake-daemon: cannot load the native addons");
            return 3;
        }
        "crash" => return 1,
        _ => {}
    }
    let layout = Layout::under(&home_dir().expect("home"));
    let key = aidex_relay::auth::load_or_create_key(&layout).expect("key");
    let code_root = canonical_code_root(entry).expect("code root");
    let mut cfg = fake::FakeConfig::new(key);
    cfg.mute = mode == "mute";
    let daemon = fake::Fake::start(cfg);
    if let Some(ms) = std::env::var("FAKE_PUBLISH_DELAY_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }
    let offset: i64 = std::env::var("FAKE_STARTED_OFFSET_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    daemon.write_state(
        &layout.state_path(&root_id(&code_root)),
        std::process::id(),
        (fake::now_ms() as i64 + offset) as u64,
        &code_root,
    );
    loop {
        std::thread::sleep(std::time::Duration::from_secs(3600));
    }
}

fn serve_direct() -> i32 {
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        if let Some(id) = msg.get("id").filter(|i| !i.is_null()) {
            println!("{}", json!({"jsonrpc": "2.0", "id": id, "result": {"direct": true}}));
        }
    }
    0
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.as_slice() {
        [entry, d, r] if d == "daemon" && r == "run" => serve_daemon(Path::new(entry)),
        [_entry] => serve_direct(),
        other => {
            eprintln!("fake-daemon: unexpected arguments {other:?}");
            2
        }
    };
    std::process::exit(code);
}
