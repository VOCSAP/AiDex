//! stdin/stdout NDJSON <-> daemon connection, with reconnection, replay of
//! `initialize` and a bounded queue for calls not yet transmitted.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::frame;
use crate::log;
use crate::open::{open_session, Backoff, Ctx, OpenError, Opened};

const MAX_QUEUED: usize = 64;
const REPLAY_PREFIX: &str = "aidex-relay-replay-";
const LOST: &str = "aidex daemon connection lost; this call may or may not have been executed";
const NOT_EXECUTED: &str = "aidex daemon unreachable: this call was NOT executed, retry";
const THREAD_STACK: usize = 256 * 1024;

enum Event {
    Stdin(String),
    StdinEof,
    Frame { conn: u64, ty: u8, payload: Vec<u8> },
    Closed { conn: u64, why: String },
    Connected(Box<Opened>),
}

/// `Err(code)` ends the relay with that exit code.
type Flow = Result<(), i32>;

/// Outcome of writing one frame to the daemon.
#[derive(Debug, PartialEq, Eq)]
enum Tx {
    Sent,
    /// Nothing reached the daemon; the connection was dropped.
    Unsent,
    /// The frame may have reached the daemon; the call was reported lost.
    Lost,
}

struct Conn {
    id: u64,
    writer: Box<dyn Write + Send>,
    /// Second handle on the socket, used to end the connection.
    socket: Option<TcpStream>,
}

impl Conn {
    fn close(self) {
        if let Some(socket) = self.socket {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

struct Queued {
    at: Instant,
    line: String,
    /// Present for a request, which expects a response.
    id: Option<Value>,
}

struct Replay {
    id: String,
    started: Instant,
}

struct Bridge {
    ctx: Arc<Ctx>,
    tx: Sender<Event>,
    out: Box<dyn Write + Send>,
    init_req: Option<String>,
    initialized_note: Option<String>,
    inflight: HashMap<String, Value>,
    conn: Option<Conn>,
    next_conn: u64,
    connecting: bool,
    replay: Option<Replay>,
    replay_seq: u64,
    queued: VecDeque<Queued>,
    last_ping: Instant,
    ping_outstanding: Option<Instant>,
}

fn spawn_thread(name: &str, f: impl FnOnce() + Send + 'static) {
    if let Err(e) = thread::Builder::new()
        .name(name.into())
        .stack_size(THREAD_STACK)
        .spawn(f)
    {
        log(&format!("cannot start thread {name}: {e}"));
    }
}

fn error_response(id: &Value, message: &str) -> String {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32603, "message": message}}).to_string()
}

/// Runs the session until stdin closes. Returns the process exit code.
pub fn run(ctx: Arc<Ctx>, first: Opened, input: Box<dyn BufRead + Send>, output: Box<dyn Write + Send>) -> i32 {
    let (tx, rx) = channel();
    let t = &ctx.timings;
    let tick = (t.ping_interval.min(t.pong_timeout).min(t.queue_ttl) / 4)
        .clamp(Duration::from_millis(5), Duration::from_millis(250));
    let mut bridge = Bridge {
        ctx: ctx.clone(),
        tx: tx.clone(),
        out: output,
        init_req: None,
        initialized_note: None,
        inflight: HashMap::new(),
        conn: None,
        next_conn: 0,
        connecting: false,
        replay: None,
        replay_seq: 0,
        queued: VecDeque::new(),
        last_ping: Instant::now(),
        ping_outstanding: None,
    };
    spawn_stdin_reader(input, tx);
    if let Err(code) = bridge.install(first) {
        return code;
    }
    loop {
        let step = match rx.recv_timeout(tick) {
            Ok(event) => bridge.handle(event),
            Err(RecvTimeoutError::Timeout) => Ok(()),
            Err(RecvTimeoutError::Disconnected) => Err(1),
        };
        if let Err(code) = step.and_then(|()| bridge.tick()) {
            return code;
        }
    }
}

fn spawn_stdin_reader(mut input: Box<dyn BufRead + Send>, tx: Sender<Event>) {
    spawn_thread("stdin", move || {
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match input.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => {
                    let _ = tx.send(Event::StdinEof);
                    return;
                }
                Ok(_) => match std::str::from_utf8(&buf) {
                    Ok(text) => {
                        let line = text.trim_end_matches(['\r', '\n']);
                        if !line.is_empty() && tx.send(Event::Stdin(line.to_string())).is_err() {
                            return;
                        }
                    }
                    Err(_) => log("dropped a stdin line that is not valid UTF-8"),
                },
            }
        }
    });
}

fn spawn_conn_reader(mut stream: TcpStream, conn: u64, tx: Sender<Event>) {
    spawn_thread("daemon-reader", move || loop {
        match frame::read_frame(&mut stream) {
            Ok((ty, payload)) => {
                if tx.send(Event::Frame { conn, ty, payload }).is_err() {
                    return;
                }
            }
            Err(e) => {
                let _ = tx.send(Event::Closed { conn, why: e.to_string() });
                return;
            }
        }
    });
}

/// A daemon that cannot run on this node (exit code 3) is retried far less
/// often than other failures, so its output does not fill `daemon.out.log`
/// for the length of the session.
const UNUSABLE_BACKOFF_CAP_MS: u64 = 60_000;

/// What to wait before opening again after `error`, `None` when no wait is needed.
fn retry_delay(error: &OpenError, usual: &mut Backoff, unusable: &mut Backoff) -> Option<Duration> {
    match error {
        OpenError::Fatal(_) => Some(usual.next()),
        OpenError::DaemonUnusable(_) => Some(unusable.next()),
        OpenError::Timeout => None,
    }
}

fn spawn_connector(ctx: Arc<Ctx>, tx: Sender<Event>) {
    spawn_thread("connector", move || {
        let mut usual = Backoff::new();
        let mut unusable = Backoff::with_cap(UNUSABLE_BACKOFF_CAP_MS);
        loop {
            match open_session(&ctx, None) {
                Ok(opened) => {
                    let _ = tx.send(Event::Connected(Box::new(opened)));
                    return;
                }
                Err(error) => {
                    if let OpenError::Fatal(why) | OpenError::DaemonUnusable(why) = &error {
                        log(&format!("cannot reconnect: {why}"));
                    }
                    if let Some(wait) = retry_delay(&error, &mut usual, &mut unusable) {
                        thread::sleep(wait);
                    }
                }
            }
        }
    });
}

impl Bridge {
    fn emit(&mut self, line: &str) -> Flow {
        writeln!(self.out, "{line}")
            .and_then(|()| self.out.flush())
            .map_err(|e| {
                log(&format!("stdout closed: {e}"));
                1
            })
    }

    fn handle(&mut self, event: Event) -> Flow {
        match event {
            Event::Stdin(line) => self.on_stdin(line),
            Event::StdinEof => {
                if let Some(mut c) = self.conn.take() {
                    let _ = frame::write_frame(&mut c.writer, frame::BYE, br#"{"reason":"stdin closed"}"#);
                    c.close();
                }
                Err(0)
            }
            Event::Frame { conn, ty, payload } => {
                if self.conn.as_ref().map(|c| c.id) != Some(conn) {
                    return Ok(());
                }
                match ty {
                    frame::MCP => self.on_mcp(&String::from_utf8_lossy(&payload)),
                    frame::PONG => {
                        self.ping_outstanding = None;
                        Ok(())
                    }
                    frame::ERROR => {
                        log(&format!("daemon ERROR: {}", String::from_utf8_lossy(&payload)));
                        Ok(())
                    }
                    other => {
                        log(&format!("ignored frame type {other:#04x}"));
                        Ok(())
                    }
                }
            }
            Event::Closed { conn, why } => {
                if self.conn.as_ref().map(|c| c.id) == Some(conn) {
                    self.lost(&why)
                } else {
                    Ok(())
                }
            }
            Event::Connected(opened) => {
                self.connecting = false;
                self.install(*opened)
            }
        }
    }

    fn on_stdin(&mut self, line: String) -> Flow {
        let parsed: Option<Value> = serde_json::from_str(&line).ok();
        let method = parsed.as_ref().and_then(|v| v.get("method")).and_then(Value::as_str);
        let id = parsed
            .as_ref()
            .and_then(|v| v.get("id"))
            .filter(|i| !i.is_null())
            .cloned();
        match (method, &id) {
            (Some("initialize"), Some(_)) => self.init_req = Some(line.clone()),
            (Some("notifications/initialized"), None) => self.initialized_note = Some(line.clone()),
            _ => {}
        }
        let q = Queued {
            at: Instant::now(),
            line,
            id: if method.is_some() { id } else { None },
        };
        if q.line.len() > frame::MAX_PAYLOAD {
            return self.refuse_oversized(&q);
        }
        if self.conn.is_some() && self.replay.is_none() && self.transmit(&q)? != Tx::Unsent {
            return Ok(());
        }
        self.enqueue(q)
    }

    fn refuse_oversized(&mut self, q: &Queued) -> Flow {
        let message = format!(
            "aidex relay: message of {} bytes exceeds the {} byte limit; NOT executed",
            q.line.len(),
            frame::MAX_PAYLOAD
        );
        match &q.id {
            Some(id) => {
                let line = json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32600, "message": message}}).to_string();
                self.emit(&line)
            }
            None => {
                log(&message);
                Ok(())
            }
        }
    }

    /// A request is registered as in flight once its frame may have reached
    /// the daemon. When the write fails, the connection ends; the call is
    /// requeued only if no byte can have been sent, otherwise it is reported
    /// lost with the other calls in flight.
    fn transmit(&mut self, q: &Queued) -> Result<Tx, i32> {
        let Some(conn) = self.conn.as_mut() else {
            return Ok(Tx::Unsent);
        };
        match frame::write_frame_tracked(&mut conn.writer, frame::MCP, q.line.as_bytes()) {
            Ok(()) => {
                self.register_in_flight(q);
                Ok(Tx::Sent)
            }
            Err(failure) => {
                let unsent = failure.is_definitely_unsent();
                if !unsent {
                    self.register_in_flight(q);
                }
                self.lost(&format!("write failed: {}", failure.error))?;
                Ok(if unsent { Tx::Unsent } else { Tx::Lost })
            }
        }
    }

    fn register_in_flight(&mut self, q: &Queued) {
        if let Some(id) = &q.id {
            self.inflight.insert(id.to_string(), id.clone());
        }
    }

    fn enqueue(&mut self, q: Queued) -> Flow {
        if self.queued.len() >= MAX_QUEUED {
            return self.reject(&q);
        }
        self.queued.push_back(q);
        Ok(())
    }

    fn reject(&mut self, q: &Queued) -> Flow {
        match &q.id {
            Some(id) => {
                let line = error_response(id, NOT_EXECUTED);
                self.emit(&line)
            }
            None => {
                log("dropped a notification that could not be transmitted");
                Ok(())
            }
        }
    }

    fn flush_queue(&mut self) -> Flow {
        while self.conn.is_some() && self.replay.is_none() {
            let Some(q) = self.queued.pop_front() else {
                break;
            };
            if self.transmit(&q)? == Tx::Unsent {
                self.queued.push_front(q);
                break;
            }
        }
        Ok(())
    }

    fn on_mcp(&mut self, line: &str) -> Flow {
        let parsed: Option<Value> = serde_json::from_str(line).ok();
        let id = parsed.as_ref().and_then(|v| v.get("id")).filter(|i| !i.is_null());
        let is_response = parsed.as_ref().is_some_and(|v| v.get("method").is_none());
        let (Some(id), true) = (id, is_response) else {
            return self.emit(line);
        };
        if self.replay.as_ref().is_some_and(|r| id.as_str() == Some(r.id.as_str())) {
            self.replay = None;
            if parsed.as_ref().is_some_and(|v| v.get("error").is_some()) {
                log(&format!("daemon refused the replayed initialize: {line}"));
            }
            if let Some(note) = self.initialized_note.clone().filter(|n| !self.queued.iter().any(|q| &q.line == n)) {
                self.transmit(&Queued { at: Instant::now(), line: note, id: None })?;
            }
            return self.flush_queue();
        }
        if self.inflight.remove(&id.to_string()).is_some() {
            self.emit(line)
        } else {
            log(&format!("dropped a response for unknown id {id}"));
            Ok(())
        }
    }

    fn install(&mut self, opened: Opened) -> Flow {
        let Opened { stream, welcome } = opened;
        if let Some(env) = welcome.get("global_env").and_then(Value::as_object) {
            for (name, daemon_value) in env {
                let own = std::env::var(name).ok();
                if own.as_deref() != daemon_value.as_str() {
                    log(&format!(
                        "{name} differs from the daemon's value; the daemon's applies to every session"
                    ));
                }
            }
        }
        let reader = match stream.try_clone() {
            Ok(r) => r,
            Err(e) => {
                log(&format!("cannot clone the daemon socket: {e}"));
                return self.respawn_connector();
            }
        };
        let _ = stream.set_write_timeout(Some(self.ctx.timings.write));
        let id = self.next_conn;
        self.next_conn += 1;
        spawn_conn_reader(reader, id, self.tx.clone());
        let socket = stream.try_clone().ok();
        self.conn = Some(Conn { id, writer: Box::new(stream), socket });
        self.last_ping = Instant::now();
        self.ping_outstanding = None;
        let unsent_init = |b: &Bridge, init: &String| !b.queued.iter().any(|q| &q.line == init);
        match self.init_req.clone().filter(|i| unsent_init(self, i)) {
            Some(init) => self.start_replay(&init),
            None => self.flush_queue(),
        }
    }

    fn respawn_connector(&mut self) -> Flow {
        if !self.connecting {
            self.connecting = true;
            spawn_connector(self.ctx.clone(), self.tx.clone());
        }
        Ok(())
    }

    fn start_replay(&mut self, init: &str) -> Flow {
        let Some(mut msg) = serde_json::from_str::<Value>(init).ok() else {
            return self.flush_queue();
        };
        self.replay_seq += 1;
        let id = format!("{REPLAY_PREFIX}{}", self.replay_seq);
        msg["id"] = Value::String(id.clone());
        let q = Queued { at: Instant::now(), line: msg.to_string(), id: None };
        if self.transmit(&q)? == Tx::Sent {
            self.replay = Some(Replay { id, started: Instant::now() });
        }
        Ok(())
    }

    fn lost(&mut self, why: &str) -> Flow {
        if let Some(c) = self.conn.take() {
            c.close();
        }
        self.replay = None;
        self.ping_outstanding = None;
        log(&format!("daemon connection lost: {why}"));
        let pending: Vec<Value> = self.inflight.drain().map(|(_, id)| id).collect();
        for id in pending {
            let line = error_response(&id, LOST);
            self.emit(&line)?;
        }
        self.respawn_connector()
    }

    fn tick(&mut self) -> Flow {
        let ttl = self.ctx.timings.queue_ttl;
        while self.queued.front().is_some_and(|q| q.at.elapsed() >= ttl) {
            if let Some(q) = self.queued.pop_front() {
                self.reject(&q)?;
            }
        }
        if self.conn.is_none() {
            return Ok(());
        }
        let t = self.ctx.timings.clone();
        if self.replay.as_ref().is_some_and(|r| r.started.elapsed() >= t.window) {
            return self.lost("the replayed initialize got no response");
        }
        match self.ping_outstanding {
            Some(sent) if sent.elapsed() >= t.pong_timeout => self.lost("PONG not received"),
            Some(_) => Ok(()),
            None if self.last_ping.elapsed() >= t.ping_interval => {
                self.last_ping = Instant::now();
                let sent = self
                    .conn
                    .as_mut()
                    .map(|c| frame::write_frame(&mut c.writer, frame::PING, b""));
                match sent {
                    Some(Ok(())) => {
                        self.ping_outstanding = Some(Instant::now());
                        Ok(())
                    }
                    Some(Err(e)) => self.lost(&format!("PING failed: {e}")),
                    None => Ok(()),
                }
            }
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::open::Timings;
    use crate::paths::Layout;
    use std::io;
    use std::sync::Mutex;

    #[derive(Clone, Default)]
    struct Captured(Arc<Mutex<Vec<u8>>>);

    impl Write for Captured {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Captured {
        fn text(&self) -> String {
            String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
        }
    }

    /// Accepts `budget` bytes, then fails with `kind`.
    struct FailAfter {
        budget: usize,
        kind: io::ErrorKind,
    }

    impl Write for FailAfter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if self.budget == 0 {
                return Err(io::Error::new(self.kind, "stub"));
            }
            let n = buf.len().min(self.budget);
            self.budget -= n;
            Ok(n)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn bridge_over(writer: impl Write + Send + 'static) -> (Bridge, Captured) {
        let ctx = Arc::new(Ctx {
            layout: Layout::under(std::path::Path::new("unused")),
            code_root: String::new(),
            root_id: String::new(),
            node: "node".into(),
            entry: "index.js".into(),
            timings: Timings::default(),
        });
        let (tx, _rx) = channel();
        let out = Captured::default();
        let bridge = Bridge {
            ctx,
            tx,
            out: Box::new(out.clone()),
            init_req: None,
            initialized_note: None,
            inflight: HashMap::new(),
            conn: Some(Conn { id: 0, writer: Box::new(writer), socket: None }),
            next_conn: 1,
            connecting: true,
            replay: None,
            replay_seq: 0,
            queued: VecDeque::new(),
            last_ping: Instant::now(),
            ping_outstanding: None,
        };
        (bridge, out)
    }

    #[test]
    fn unusable_daemon_is_retried_up_to_every_sixty_seconds_other_failures_every_five() {
        let (mut usual, mut unusable) = (Backoff::new(), Backoff::with_cap(UNUSABLE_BACKOFF_CAP_MS));
        let fatal = OpenError::Fatal("x".into());
        let code3 = OpenError::DaemonUnusable("x".into());
        let (mut last_fatal, mut last_unusable) = (Duration::ZERO, Duration::ZERO);
        for _ in 0..14 {
            last_fatal = retry_delay(&fatal, &mut usual, &mut unusable).unwrap();
            last_unusable = retry_delay(&code3, &mut usual, &mut unusable).unwrap();
        }
        assert!(last_fatal <= Duration::from_millis(6250), "{last_fatal:?}");
        assert!(
            last_unusable >= Duration::from_millis(60_000) && last_unusable <= Duration::from_millis(75_000),
            "{last_unusable:?}"
        );
        assert!(retry_delay(&OpenError::Timeout, &mut usual, &mut unusable).is_none());
    }

    const CALL: &str = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"note"}}"#;

    #[test]
    fn call_whose_write_failed_before_any_byte_is_queued_not_reported_lost() {
        let (mut b, out) = bridge_over(FailAfter { budget: 0, kind: io::ErrorKind::BrokenPipe });
        b.on_stdin(CALL.to_string()).unwrap();
        assert!(b.conn.is_none());
        assert_eq!(b.queued.len(), 1);
        assert!(out.text().is_empty(), "{}", out.text());
    }

    #[test]
    fn call_whose_write_stopped_midway_is_reported_lost_and_not_queued() {
        let (mut b, out) = bridge_over(FailAfter { budget: 6, kind: io::ErrorKind::BrokenPipe });
        b.on_stdin(CALL.to_string()).unwrap();
        assert!(b.conn.is_none());
        assert!(b.queued.is_empty(), "a call that may have been sent was queued for sending again");
        assert!(out.text().contains("may or may not have been executed"), "{}", out.text());
    }

    #[test]
    fn call_whose_write_timed_out_is_reported_lost_and_not_queued() {
        let (mut b, out) = bridge_over(FailAfter { budget: 0, kind: io::ErrorKind::TimedOut });
        b.on_stdin(CALL.to_string()).unwrap();
        assert!(b.queued.is_empty());
        assert!(out.text().contains("may or may not have been executed"), "{}", out.text());
    }

    #[test]
    fn notification_whose_write_failed_midway_is_dropped_not_queued() {
        let (mut b, out) = bridge_over(FailAfter { budget: 6, kind: io::ErrorKind::BrokenPipe });
        b.on_stdin(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#.to_string()).unwrap();
        assert!(b.queued.is_empty());
        assert!(out.text().is_empty());
    }
}
