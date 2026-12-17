//! The shell <-> host protocol: one JSON object per line over the shell's
//! stdin/stdout (docs/dev/native-host.md, "The host protocol").
//!
//!   shell -> host  { "id": 7, "m": "win.setBounds", "p": { ... } }
//!   host -> shell  { "id": 7, "r": <result> } | { "id": 7, "e": "message" }
//!   host -> shell  { "ev": "win.event", "p": { ... } }
//!
//! Nothing here panics on what the shell sends: a bad line is logged and
//! answered (when it has an id) or dropped.

use serde_json::{json, Map, Value};
use std::io::{self, BufRead};

/// The longest line the host reads from the shell. Longer ones are skipped up
/// to their newline and reported, never buffered.
pub const MAX_LINE: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    /// A number or a string, echoed back as it came.
    pub id: Value,
    pub m: String,
    /// Always an object (an absent or null `p` is `{}`).
    pub p: Map<String, Value>,
}

/// Why a line isn't a request; `id` is set when the line had a usable one, so
/// the shell can still be answered.
#[derive(Debug, PartialEq)]
pub struct BadLine {
    pub id: Option<Value>,
    pub reason: String,
}

fn usable_id(v: &Value) -> bool {
    match v {
        Value::Number(n) => n.is_u64() || n.is_i64(),
        Value::String(s) => !s.is_empty() && s.len() <= 64,
        _ => false,
    }
}

pub fn parse_line(line: &[u8]) -> Result<Request, BadLine> {
    let bad = |id: Option<Value>, reason: &str| BadLine { id, reason: reason.to_string() };
    let v: Value = serde_json::from_slice(line).map_err(|_| bad(None, "not JSON"))?;
    let Value::Object(mut o) = v else { return Err(bad(None, "not an object")) };
    let id = o.remove("id").filter(usable_id);
    let Some(id) = id else { return Err(bad(None, "no usable id")) };
    let m = match o.remove("m") {
        Some(Value::String(m)) if !m.is_empty() && m.len() <= 64 => m,
        _ => return Err(bad(Some(id), "no method")),
    };
    let p = match o.remove("p") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(p)) => p,
        Some(_) => return Err(bad(Some(id), "params must be an object")),
    };
    Ok(Request { id, m, p })
}

pub fn reply_ok(id: &Value, r: Value) -> String {
    line(json!({ "id": id, "r": r }))
}

pub fn reply_err(id: &Value, e: &str) -> String {
    line(json!({ "id": id, "e": e }))
}

pub fn event(ev: &str, p: Value) -> String {
    line(json!({ "ev": ev, "p": p }))
}

fn line(v: Value) -> String {
    // serde_json never writes a raw newline inside a value, so one value is one line.
    let mut s = v.to_string();
    s.push('\n');
    s
}

/// One line from a reader, bounded.
#[derive(Debug, PartialEq)]
pub enum Line {
    Text(Vec<u8>),
    /// A line longer than the limit; its bytes were skipped.
    TooLong(usize),
}

/// Reads lines of at most `max` bytes. A longer line is skipped to its end
/// without being held in memory.
pub struct LineReader<R> {
    inner: R,
    max: usize,
}

impl<R: BufRead> LineReader<R> {
    pub fn new(inner: R, max: usize) -> Self {
        Self { inner, max }
    }

    /// The next line without its newline; None at the end of the stream. A
    /// last line without a newline still counts.
    pub fn next_line(&mut self) -> io::Result<Option<Line>> {
        let mut buf = Vec::new();
        let mut skipped: Option<usize> = None;
        loop {
            let chunk = match self.inner.fill_buf() {
                Ok(c) => c,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            };
            if chunk.is_empty() {
                return Ok(match skipped {
                    Some(n) => Some(Line::TooLong(n)),
                    None if buf.is_empty() => None,
                    None => Some(Line::Text(buf)),
                });
            }
            let (part, found) = match chunk.iter().position(|&b| b == b'\n') {
                Some(i) => (&chunk[..i], Some(i + 1)),
                None => (chunk, None),
            };
            let used = found.unwrap_or(part.len());
            match skipped.as_mut() {
                Some(n) => *n += part.len(),
                None if buf.len() + part.len() > self.max => {
                    skipped = Some(buf.len() + part.len());
                    buf = Vec::new();
                }
                None => buf.extend_from_slice(part),
            }
            self.inner.consume(used);
            if found.is_some() {
                return Ok(Some(match skipped {
                    Some(n) => Line::TooLong(n),
                    None => Line::Text(buf),
                }));
            }
        }
    }
}

/// Typed access to a request's params, with messages the shell can log.
pub trait Params {
    fn str_of(&self, k: &str) -> Result<&str, String>;
    fn opt_str(&self, k: &str) -> Option<&str>;
    fn f64_of(&self, k: &str) -> Result<f64, String>;
    fn opt_f64(&self, k: &str) -> Option<f64>;
    fn bool_or(&self, k: &str, d: bool) -> bool;
}

impl Params for Map<String, Value> {
    fn str_of(&self, k: &str) -> Result<&str, String> {
        self.get(k).and_then(Value::as_str).ok_or_else(|| format!("`{k}` must be a string"))
    }
    fn opt_str(&self, k: &str) -> Option<&str> {
        self.get(k).and_then(Value::as_str)
    }
    fn f64_of(&self, k: &str) -> Result<f64, String> {
        self.opt_f64(k).ok_or_else(|| format!("`{k}` must be a number"))
    }
    fn opt_f64(&self, k: &str) -> Option<f64> {
        self.get(k).and_then(Value::as_f64).filter(|v| v.is_finite())
    }
    fn bool_or(&self, k: &str, d: bool) -> bool {
        self.get(k).and_then(Value::as_bool).unwrap_or(d)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn parses_a_request() {
        let r = parse_line(br#"{"id":7,"m":"win.setBounds","p":{"id":1,"x":2}}"#).unwrap();
        assert_eq!(r.id, json!(7));
        assert_eq!(r.m, "win.setBounds");
        assert_eq!(r.p.get("x"), Some(&json!(2)));
    }

    #[test]
    fn absent_or_null_params_are_an_empty_object() {
        assert!(parse_line(br#"{"id":1,"m":"host.hello"}"#).unwrap().p.is_empty());
        assert!(parse_line(br#"{"id":"a","m":"host.hello","p":null}"#).unwrap().p.is_empty());
    }

    #[test]
    fn refuses_malformed_lines_without_panicking() {
        for line in [&b"not json"[..], b"[]", b"42", b"\"x\"", b"{}", br#"{"m":"x"}"#, br#"{"id":true,"m":"x"}"#, br#"{"id":1.5,"m":"x"}"#, b"\xff\xfe", b""] {
            assert!(parse_line(line).is_err(), "{:?}", String::from_utf8_lossy(line));
        }
    }

    #[test]
    fn keeps_the_id_when_only_the_rest_is_wrong() {
        let e = parse_line(br#"{"id":3,"p":{}}"#).unwrap_err();
        assert_eq!(e.id, Some(json!(3)));
        let e = parse_line(br#"{"id":3,"m":"x","p":[1]}"#).unwrap_err();
        assert_eq!(e.id, Some(json!(3)));
        let e = parse_line(br#"{"id":3,"m":""}"#).unwrap_err();
        assert_eq!(e.id, Some(json!(3)));
        let long = format!(r#"{{"id":3,"m":"{}"}}"#, "x".repeat(65));
        assert_eq!(parse_line(long.as_bytes()).unwrap_err().id, Some(json!(3)));
    }

    #[test]
    fn replies_and_events_are_one_line_each() {
        let r = reply_ok(&json!(1), json!({"a":"line\nbreak"}));
        assert_eq!(r.matches('\n').count(), 1);
        assert!(r.ends_with('\n'));
        assert_eq!(serde_json::from_str::<Value>(&r).unwrap(), json!({"id":1,"r":{"a":"line\nbreak"}}));
        assert_eq!(serde_json::from_str::<Value>(&reply_err(&json!("x"), "no")).unwrap(), json!({"id":"x","e":"no"}));
        assert_eq!(serde_json::from_str::<Value>(&event("tray.click", json!({}))).unwrap(), json!({"ev":"tray.click","p":{}}));
    }

    #[test]
    fn reads_lines_and_the_last_one_without_a_newline() {
        let mut r = LineReader::new(Cursor::new(b"a\n\nbc\nd".to_vec()), 10);
        assert_eq!(r.next_line().unwrap(), Some(Line::Text(b"a".to_vec())));
        assert_eq!(r.next_line().unwrap(), Some(Line::Text(vec![])));
        assert_eq!(r.next_line().unwrap(), Some(Line::Text(b"bc".to_vec())));
        assert_eq!(r.next_line().unwrap(), Some(Line::Text(b"d".to_vec())));
        assert_eq!(r.next_line().unwrap(), None);
    }

    #[test]
    fn skips_a_line_over_the_limit_and_carries_on() {
        // A small BufReader capacity so the long line spans many reads.
        let data = format!("{}\nok\n{}", "x".repeat(100), "y".repeat(11));
        let mut r = LineReader::new(io::BufReader::with_capacity(7, Cursor::new(data.into_bytes())), 10);
        assert_eq!(r.next_line().unwrap(), Some(Line::TooLong(100)));
        assert_eq!(r.next_line().unwrap(), Some(Line::Text(b"ok".to_vec())));
        assert_eq!(r.next_line().unwrap(), Some(Line::TooLong(11)));
        assert_eq!(r.next_line().unwrap(), None);
    }

    #[test]
    fn a_line_exactly_at_the_limit_is_kept() {
        let mut r = LineReader::new(Cursor::new(b"0123456789\n".to_vec()), 10);
        assert_eq!(r.next_line().unwrap(), Some(Line::Text(b"0123456789".to_vec())));
    }

    #[test]
    fn params_are_typed() {
        let p = parse_line(br#"{"id":1,"m":"x","p":{"s":"a","n":2,"b":true,"nan":"1"}}"#).unwrap().p;
        assert_eq!(p.str_of("s").unwrap(), "a");
        assert!(p.str_of("n").is_err());
        assert_eq!(p.f64_of("n").unwrap(), 2.0);
        assert!(p.f64_of("nan").is_err());
        assert!(p.bool_or("b", false));
        assert!(!p.bool_or("missing", false));
    }
}
