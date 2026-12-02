//! Relay between an MCP client (stdio, NDJSON) and the shared AiDex daemon.

pub mod auth;
pub mod bridge;
pub mod fallback;
pub mod frame;
pub mod launch;
pub mod open;
pub mod paths;
pub mod proc;
#[cfg(windows)]
pub mod winacl;

use std::path::PathBuf;
use std::sync::Arc;

use open::{open_session, Ctx, Timings};

pub fn log(msg: &str) {
    eprintln!("aidex-relay: {msg}");
}

struct Args {
    node: Option<PathBuf>,
    entry: Option<PathBuf>,
}

fn parse_args(args: Vec<String>) -> Result<Args, String> {
    let mut parsed = Args { node: None, entry: None };
    let mut it = args.into_iter();
    while let Some(flag) = it.next() {
        let slot = match flag.as_str() {
            "--node" => &mut parsed.node,
            "--entry" => &mut parsed.entry,
            other => return Err(format!("unknown argument {other} (usage: aidex-relay [--node PATH] [--entry PATH])")),
        };
        *slot = Some(PathBuf::from(it.next().ok_or_else(|| format!("{flag} needs a value"))?));
    }
    Ok(parsed)
}

/// `<root>/relay/target/<profile>/aidex-relay` serves `<root>/build/index.js`.
fn default_entry() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let root = exe.ancestors().nth(4)?;
    Some(root.join("build").join("index.js"))
}

/// Runs the relay and returns the process exit code.
pub fn run(args: Vec<String>) -> i32 {
    let args = match parse_args(args) {
        Ok(a) => a,
        Err(e) => {
            log(&e);
            return 2;
        }
    };
    let node = args
        .node
        .or_else(|| std::env::var_os("AIDEX_NODE").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("node"));
    let Some(entry) = args.entry.or_else(default_entry).filter(|p| p.is_file()) else {
        log("cannot find build/index.js; pass --entry PATH");
        return 2;
    };
    if std::env::var("AIDEX_DAEMON").is_ok_and(|v| v.eq_ignore_ascii_case("off")) {
        return fallback::run_direct(&node, &entry);
    }
    let (Some(home), Ok(code_root)) = (paths::home_dir(), paths::canonical_code_root(&entry)) else {
        log("cannot resolve the home directory or the code root; using the direct server");
        return fallback::run_direct(&node, &entry);
    };
    let ctx = Arc::new(Ctx {
        layout: paths::Layout::under(&home),
        root_id: paths::root_id(&code_root),
        code_root,
        node,
        entry,
        timings: Timings::from_env(),
    });
    match open_session(&ctx, Some(ctx.timings.window)) {
        Ok(opened) => bridge::run(
            ctx,
            opened,
            Box::new(std::io::BufReader::new(std::io::stdin())),
            Box::new(std::io::stdout()),
        ),
        Err(e) => {
            log(&format!("no daemon session ({e:?}); using the direct server"));
            fallback::run_direct(&ctx.node, &ctx.entry)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_node_and_entry() {
        let a = parse_args(args(&["--node", "n", "--entry", "e"])).unwrap();
        assert_eq!((a.node, a.entry), (Some("n".into()), Some("e".into())));
    }

    #[test]
    fn refuses_unknown_and_valueless_flags() {
        assert!(parse_args(args(&["--bogus"])).is_err());
        assert!(parse_args(args(&["--node"])).is_err());
    }
}
