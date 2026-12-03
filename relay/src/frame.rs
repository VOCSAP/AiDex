use std::io::{self, Read, Write};

pub const MAX_PAYLOAD: usize = 16 * 1024 * 1024;
/// Largest payload accepted before the peer has proven the shared key.
pub const PRE_AUTH_MAX_PAYLOAD: usize = 64 * 1024;

pub const CHALLENGE: u8 = 0x01;
pub const AUTH: u8 = 0x02;
pub const AUTH_OK: u8 = 0x03;
pub const HELLO: u8 = 0x04;
pub const WELCOME: u8 = 0x05;
pub const MCP: u8 = 0x10;
pub const BYE: u8 = 0x12;
pub const PING: u8 = 0x13;
pub const PONG: u8 = 0x14;
pub const ERROR: u8 = 0x15;

#[derive(Debug)]
pub struct WriteFailure {
    pub error: io::Error,
    pub wrote_any: bool,
}

impl WriteFailure {
    /// True only when no byte can have reached the peer. A timed-out send
    /// leaves that undetermined even if the call reported nothing written
    /// (Windows `SO_SNDTIMEO`), so it never counts.
    pub fn is_definitely_unsent(&self) -> bool {
        !self.wrote_any && !matches!(self.error.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock)
    }
}

/// The length prefix counts the type byte and the payload.
pub fn write_frame_tracked<W: Write>(w: &mut W, ty: u8, payload: &[u8]) -> Result<(), WriteFailure> {
    if payload.len() > MAX_PAYLOAD {
        return Err(WriteFailure {
            error: io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("frame payload of {} bytes exceeds {MAX_PAYLOAD}", payload.len()),
            ),
            wrote_any: false,
        });
    }
    let mut buf = Vec::with_capacity(5 + payload.len());
    buf.extend_from_slice(&((payload.len() + 1) as u32).to_le_bytes());
    buf.push(ty);
    buf.extend_from_slice(payload);
    let mut done = 0;
    while done < buf.len() {
        match w.write(&buf[done..]) {
            Ok(0) => {
                return Err(WriteFailure {
                    error: io::Error::new(io::ErrorKind::WriteZero, "the peer accepts no more bytes"),
                    wrote_any: done > 0,
                })
            }
            Ok(n) => done += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(WriteFailure { error, wrote_any: done > 0 }),
        }
    }
    w.flush().map_err(|error| WriteFailure { error, wrote_any: true })
}

pub fn write_frame<W: Write>(w: &mut W, ty: u8, payload: &[u8]) -> io::Result<()> {
    write_frame_tracked(w, ty, payload).map_err(|f| f.error)
}

pub fn read_frame<R: Read>(r: &mut R) -> io::Result<(u8, Vec<u8>)> {
    read_frame_max(r, MAX_PAYLOAD)
}

/// A frame declaring more than `max_payload` is refused before its body is read.
pub fn read_frame_max<R: Read>(r: &mut R, max_payload: usize) -> io::Result<(u8, Vec<u8>)> {
    let mut header = [0u8; 4];
    r.read_exact(&mut header)?;
    let len = u32::from_le_bytes(header) as usize;
    if len == 0 || len - 1 > max_payload {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("protocol violation: frame length {len} (limit {max_payload})"),
        ));
    }
    let mut ty = [0u8; 1];
    r.read_exact(&mut ty)?;
    let mut payload = vec![0u8; len - 1];
    r.read_exact(&mut payload)?;
    Ok((ty[0], payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let mut buf = Vec::new();
        write_frame(&mut buf, MCP, b"{\"a\":1}").unwrap();
        assert_eq!(&buf[..4], &8u32.to_le_bytes());
        let (ty, payload) = read_frame(&mut buf.as_slice()).unwrap();
        assert_eq!((ty, payload.as_slice()), (MCP, &b"{\"a\":1}"[..]));
    }

    #[test]
    fn oversized_declared_length_is_refused_before_the_body() {
        let mut buf = Vec::new();
        buf.extend_from_slice(&((PRE_AUTH_MAX_PAYLOAD as u32) + 2).to_le_bytes());
        buf.push(CHALLENGE);
        let err = read_frame_max(&mut buf.as_slice(), PRE_AUTH_MAX_PAYLOAD).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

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

    #[test]
    fn failure_before_any_byte_is_definitely_unsent() {
        let mut w = FailAfter { budget: 0, kind: io::ErrorKind::BrokenPipe };
        let failure = write_frame_tracked(&mut w, MCP, b"{}").unwrap_err();
        assert!(!failure.wrote_any && failure.is_definitely_unsent());
    }

    #[test]
    fn failure_after_a_partial_write_is_not_definitely_unsent() {
        let mut w = FailAfter { budget: 3, kind: io::ErrorKind::BrokenPipe };
        let failure = write_frame_tracked(&mut w, MCP, b"{}").unwrap_err();
        assert!(failure.wrote_any && !failure.is_definitely_unsent());
    }

    #[test]
    fn timeout_is_never_definitely_unsent_even_with_nothing_reported_written() {
        let mut w = FailAfter { budget: 0, kind: io::ErrorKind::TimedOut };
        let failure = write_frame_tracked(&mut w, MCP, b"{}").unwrap_err();
        assert!(!failure.wrote_any && !failure.is_definitely_unsent());
    }

    #[test]
    fn payload_of_exactly_the_limit_is_written_and_one_more_byte_is_refused() {
        let mut sink = Vec::new();
        write_frame(&mut sink, MCP, &vec![b'a'; MAX_PAYLOAD]).unwrap();
        assert_eq!(sink.len(), MAX_PAYLOAD + 5);
        let err = write_frame(&mut Vec::new(), MCP, &vec![b'a'; MAX_PAYLOAD + 1]).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn zero_length_is_refused() {
        let buf = 0u32.to_le_bytes();
        assert!(read_frame(&mut buf.as_slice()).is_err());
    }
}
