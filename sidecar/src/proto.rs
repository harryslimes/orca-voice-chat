// The wire format between the plugin's worker and this process. Every message, both ways, is
// one type byte, a u32 little-endian payload length, then the payload. Integers are little
// endian; times are microseconds on this process's monotonic clock (see `Clock`).
//
// worker -> sidecar
//   'P' PCM16 mono samples at the session rate, appended to the playback queue
//   'F' drop the playback queue (barge-in); answered by a 'D'
//   'Q' quit (closing stdin does the same)
// sidecar -> worker
//   'H' JSON: the devices opened, their native formats, whether the match hit
//   'M' i64 capture time of the frame's first sample, i64 now, then one PCM16 frame
//   'C' i64 now, i64 time the first sample is due to sound, u64 its stream index, u32 count
//   'D' i64 now, u64 samples dropped from the queue (a flush, or no output device)
//   'E' JSON {scope, message, fatal}
//   'L' UTF-8 log line
//
// Stream indices count every sample ever received in 'P', so a 'C' or 'D' names exactly which
// samples it covers and the worker can hand the very same samples to its echo canceller.
use std::io::{self, Read};

pub const MAX_PAYLOAD: usize = 16 << 20;

pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn mic(captured_us: i64, now_us: i64, pcm: &[i16]) -> Vec<u8> {
    let mut p = Vec::with_capacity(16 + pcm.len() * 2);
    p.extend_from_slice(&captured_us.to_le_bytes());
    p.extend_from_slice(&now_us.to_le_bytes());
    for s in pcm {
        p.extend_from_slice(&s.to_le_bytes());
    }
    frame(b'M', &p)
}

pub fn consumed(now_us: i64, due_us: i64, first: u64, count: u32) -> Vec<u8> {
    let mut p = Vec::with_capacity(28);
    p.extend_from_slice(&now_us.to_le_bytes());
    p.extend_from_slice(&due_us.to_le_bytes());
    p.extend_from_slice(&first.to_le_bytes());
    p.extend_from_slice(&count.to_le_bytes());
    frame(b'C', &p)
}

pub fn dropped(now_us: i64, count: u64) -> Vec<u8> {
    let mut p = Vec::with_capacity(16);
    p.extend_from_slice(&now_us.to_le_bytes());
    p.extend_from_slice(&count.to_le_bytes());
    frame(b'D', &p)
}

pub fn error(scope: &str, message: &str, fatal: bool) -> Vec<u8> {
    let json = format!(
        "{{\"scope\":{},\"message\":{},\"fatal\":{}}}",
        json_str(scope),
        json_str(message),
        fatal
    );
    frame(b'E', json.as_bytes())
}

pub fn log(line: &str) -> Vec<u8> {
    frame(b'L', line.as_bytes())
}

// Reads one message; Ok(None) at a clean end of stream.
pub fn read_frame(r: &mut impl Read) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut head = [0u8; 5];
    match r.read_exact(&mut head[..1]) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    r.read_exact(&mut head[1..])?;
    let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len > MAX_PAYLOAD {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("message of {len} bytes")));
    }
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload)?;
    Ok(Some((head[0], payload)))
}

pub fn pcm_from_bytes(b: &[u8]) -> Vec<i16> {
    b.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect()
}

pub fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip_in_one_stream() {
        let mut wire = Vec::new();
        wire.extend(frame(b'P', &[1, 0, 255, 255]));
        wire.extend(frame(b'F', &[]));
        let mut r = &wire[..];
        let (k, p) = read_frame(&mut r).unwrap().unwrap();
        assert_eq!(k, b'P');
        assert_eq!(pcm_from_bytes(&p), vec![1, -1]);
        assert_eq!(read_frame(&mut r).unwrap(), Some((b'F', vec![])));
        assert_eq!(read_frame(&mut r).unwrap(), None);
    }

    #[test]
    fn a_truncated_message_is_an_error_not_an_end() {
        let wire = frame(b'P', &[1, 2, 3, 4]);
        let mut r = &wire[..7];
        assert!(read_frame(&mut r).is_err());
    }

    #[test]
    fn layouts_match_what_the_worker_parses() {
        let m = mic(-5, 7, &[1, -2]);
        assert_eq!(m[0], b'M');
        assert_eq!(u32::from_le_bytes(m[1..5].try_into().unwrap()), 20);
        assert_eq!(i64::from_le_bytes(m[5..13].try_into().unwrap()), -5);
        assert_eq!(i64::from_le_bytes(m[13..21].try_into().unwrap()), 7);
        assert_eq!(pcm_from_bytes(&m[21..]), vec![1, -2]);
        let c = consumed(1, 2, 3, 4);
        assert_eq!(c.len(), 5 + 28);
        assert_eq!(u64::from_le_bytes(c[21..29].try_into().unwrap()), 3);
        assert_eq!(u32::from_le_bytes(c[29..33].try_into().unwrap()), 4);
        assert_eq!(dropped(1, 9).len(), 5 + 16);
    }

    #[test]
    fn json_strings_are_escaped() {
        assert_eq!(json_str("a\"b\\c\nd\u{1}"), "\"a\\\"b\\\\c\\nd\\u0001\"");
        let e = error("input", "gone", true);
        assert_eq!(&e[5..], br#"{"scope":"input","message":"gone","fatal":true}"#);
    }

    #[test]
    fn oversized_lengths_are_refused_before_allocating() {
        let mut wire = vec![b'P'];
        wire.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(read_frame(&mut &wire[..]).is_err());
    }
}
