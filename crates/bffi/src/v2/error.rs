//! E1 is positional. This subset has at most 16 typed payload fields,
//! one immediate cause and no native stack.
use crate::{BffiError, dts::v2::Declaration, types::wire::*};
use std::fmt::Write;

pub(crate) const MAX_ERROR: usize = 1 << 20;
/// Status plus the optional serialized E1 buffer.
pub struct Failure(pub u32, pub Vec<u8>);

struct Text(String);
impl Write for Text {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        if s.len() > MAX_ERROR - self.0.len() {
            return Err(std::fmt::Error);
        }
        self.0.push_str(s);
        Ok(())
    }
}
struct Envelope<'a> {
    budget: Option<(&'a str, &'a str, u64)>,
    code: u32,
    category: &'a str,
    family: Option<&'a str>,
    name: &'a str,
    message: &'a str,
    payload: Option<&'a [u8]>,
    cause: Option<(Option<&'a str>, &'a str)>,
    stage: &'a str,
}

impl Envelope<'_> {
    fn encode(self) -> Failure {
        let limit = self.code == 18;
        let (reason, path, max) =
            self.budget
                .unwrap_or(("error-bytes", "$.error", MAX_ERROR as u64));
        // Header + three record headers + code + up to nine length prefixes,
        // optional units, two diagnostic u64s. Compute the exact byte count.
        let text = |s: &str| 5usize.saturating_add(s.len());
        let size = [
            12,
            5,
            5,
            text(self.category),
            self.family.map_or(1, text),
            text(self.name),
            text(self.message),
            self.payload.map_or(1, |v| v.len()),
            self.cause.map_or(1, |(n, s)| {
                5usize
                    .saturating_add(n.map_or(1, text))
                    .saturating_add(text(s))
            }),
            text(self.stage),
            1,
            if limit {
                5 + text(reason) + text(path) + 9 + 1
            } else {
                1
            },
        ]
        .into_iter()
        .fold(0usize, usize::saturating_add);
        if size > MAX_ERROR {
            return framework(18, self.stage);
        }
        let mut b = Vec::new();
        if b.try_reserve_exact(size).is_err() {
            return Failure(self.code, Vec::new());
        }
        b.extend_from_slice(b"BFER\x01\0\0\0");
        b.extend_from_slice(&((size - 12) as u32).to_le_bytes());
        encode_record_header(&mut b, 10);
        encode_i32(&mut b, self.code as i32);
        encode_str(&mut b, self.category);
        if let Some(s) = self.family {
            encode_str(&mut b, s)
        } else {
            b.push(TAG_UNIT)
        }
        encode_str(&mut b, self.name);
        encode_str(&mut b, self.message);
        if let Some(payload) = self.payload {
            b.extend_from_slice(payload)
        } else {
            b.push(TAG_UNIT)
        }
        if let Some((n, s)) = self.cause {
            encode_record_header(&mut b, 2);
            if let Some(n) = n {
                encode_str(&mut b, n)
            } else {
                b.push(TAG_UNIT)
            }
            encode_str(&mut b, s)
        } else {
            b.push(TAG_UNIT)
        }
        encode_str(&mut b, self.stage);
        b.push(TAG_UNIT);
        if limit {
            encode_record_header(&mut b, 4);
            encode_str(&mut b, reason);
            encode_str(&mut b, path);
            encode_u64(&mut b, max);
            b.push(TAG_UNIT);
        } else {
            b.push(TAG_UNIT)
        }
        debug_assert_eq!(b.len(), size);
        Failure(self.code, b)
    }
}

pub(crate) fn framework(code: u32, stage: &str) -> Failure {
    let (category, name) = match code {
        17 => ("cancelled", "Cancelled"),
        15 => ("timeout", "Timeout"),
        18 => ("resource", "ResourceLimit"),
        19 => ("transport", "TransportError"),
        2 => ("framework", "Panic"),
        4 => ("framework", "InvalidHandle"),
        5 => ("framework", "TableFull"),
        9 => ("framework", "NullPointer"),
        11 => ("framework", "InvalidArgument"),
        12 => ("framework", "WrongThread"),
        _ => ("framework", "Error"),
    };
    Envelope {
        budget: None,
        code,
        category,
        family: None,
        name,
        message: name,
        payload: None,
        cause: None,
        stage,
    }
    .encode()
}

pub(crate) fn typed(e: BffiError, decl: Declaration, stage: &str) -> Failure {
    let invalid = || framework(19, stage);
    let Declaration::Error(def, _) = decl else {
        return invalid();
    };
    let code = e.status_u32();
    if code == 15 {
        return framework(15, stage);
    }
    let Some(r) = e.rich else { return invalid() };
    let Some(v) = def
        .variants
        .iter()
        .find(|v| v.code == code && Some(v.name) == r.variant.as_deref())
    else {
        return invalid();
    };
    let payload = r.payload.as_deref();
    let n = v.fields.len();
    if n == 0 && payload.is_some()
        || n != 0
            && !payload.is_some_and(|b| {
                b.len() == 5 + n * 9
                    && b[0] == TAG_RECORD
                    && b[1..5] == (n as u32).to_le_bytes()
                    && b[5..].as_chunks::<9>().0.iter().all(|f| f[0] == TAG_U64)
            })
    {
        return invalid();
    }
    if e.message.len() > MAX_ERROR {
        return framework(18, stage);
    }
    let mut cause = Text(String::new());
    let source = if let Some(s) = e.source {
        if write!(&mut cause, "{s}").is_err() {
            return framework(18, stage);
        }
        Some(cause.0.as_str())
    } else {
        None
    };
    Envelope {
        budget: None,
        code,
        category: "typed",
        family: Some(def.js_name),
        name: v.name,
        message: &e.message,
        payload,
        cause: source.map(|s| (None, s)),
        stage,
    }
    .encode()
}

pub(super) fn limit(reason: &str, path: &str, max: usize) -> Failure {
    limit_at(reason, path, max, "sync.call")
}
pub(super) fn limit_at(reason: &str, path: &str, max: usize, stage: &str) -> Failure {
    // Leave space for framing even when a recursive path has long field names.
    let path = if path.len() > 3800 {
        if path.starts_with("$.params") {
            "$.params"
        } else if path.starts_with("$.error") {
            "$.error"
        } else {
            "$.result"
        }
    } else {
        path
    };
    Envelope {
        budget: Some((reason, path, max as u64)),
        code: 18,
        category: "resource",
        family: None,
        name: "ResourceLimit",
        message: "ResourceLimit",
        payload: None,
        cause: None,
        stage,
    }
    .encode()
}

#[derive(Clone, Copy)]
/// Stable application identity and exact payload evidence.
pub struct FamilyDef {
    /// Module-local stable family key.
    pub id: &'static str,
    /// Derived error descriptor.
    pub declaration: Declaration,
}
/// Immediate cause without recursion or implicit stringification.
pub struct ImmediateCause {
    /// Source name only when known.
    pub name: Option<String>,
    /// Explicit source text.
    pub message: String,
}
/// Derived from the same variants as the declaration. No Display conversion.
pub trait Family {
    /// Identity used for metadata and E1.
    const DEF: FamilyDef;
    /// Write the positional payload and select the variant.
    fn payload(&self, w: &mut super::codec::Writer) -> super::codec::Checked<(u32, &'static str)>;
    /// Optional explicit message and immediate cause text.
    fn context(&self) -> Option<(&str, Option<&ImmediateCause>)> {
        None
    }
}
/// Explicit message and immediate source text supplied by the application.
pub struct WithContext<E> {
    /// Concrete application variant.
    pub error: Box<E>,
    /// Application message.
    pub message: String,
    /// Immediate cause text, if supplied.
    pub cause: Option<ImmediateCause>,
}
impl<E: Family> Family for WithContext<E> {
    const DEF: FamilyDef = E::DEF;
    fn payload(&self, w: &mut super::codec::Writer) -> super::codec::Checked<(u32, &'static str)> {
        self.error.payload(w)
    }
    fn context(&self) -> Option<(&str, Option<&ImmediateCause>)> {
        Some((&self.message, self.cause.as_ref()))
    }
}
/// Encode a declared failure at its actual delivery stage.
pub fn application<E: Family>(e: E, stage: &'static str) -> Failure {
    counted(e, stage, &mut 0)
}
pub(super) fn counted<E: Family>(e: E, stage: &'static str, nodes: &mut usize) -> Failure {
    let Declaration::Error(d, _) = E::DEF.declaration else {
        return framework(19, stage);
    };
    let mut writer = super::codec::Writer::error(stage);
    let (code, name) = match e.payload(&mut writer) {
        Ok(pair) => pair,
        Err(f) => return f,
    };
    // The outer sequence was already charged by the chunk.
    *nodes = writer.nodes() - usize::from(stage == "stream.item");
    let bytes = writer.finish();
    if code < 4096
        || !d
            .variants
            .iter()
            .any(|v| v.code == code && v.name == name && v.fields.is_empty() == bytes.is_empty())
    {
        return framework(19, stage);
    }
    let (message, cause) = e.context().unwrap_or((name, None));
    Envelope {
        budget: None,
        code,
        category: "typed",
        family: Some(E::DEF.id),
        name,
        message,
        payload: (!bytes.is_empty()).then_some(bytes.as_slice()),
        cause: cause.map(|c| (c.name.as_deref(), c.message.as_str())),
        stage,
    }
    .encode()
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn e1_includes_header_in_the_budget() {
        fn frame(message: &str, cause: Option<(Option<&str>, &str)>) -> Failure {
            Envelope {
                budget: None,
                code: 4097,
                category: "typed",
                family: Some("Lookup"),
                name: "Empty",
                message,
                payload: None,
                cause,
                stage: "async.reject",
            }
            .encode()
        }
        let make = |msg: &str| frame(msg, None);
        let remaining = MAX_ERROR - make("").1.len();
        let exact = make(&"x".repeat(remaining));
        assert_eq!(exact.0, 4097);
        assert_eq!(exact.1.len(), MAX_ERROR);
        let excess = make(&"x".repeat(remaining + 1));
        assert_eq!(excess.0, 18);
        assert!(excess.1.len() <= 4096);
        let caused = |detail: &str| frame("outer", Some((Some("Store"), detail)));
        let room = MAX_ERROR - caused("").1.len();
        let exact = caused(&"x".repeat(room));
        assert_eq!((exact.0, exact.1.len()), (4097, MAX_ERROR));
        assert_eq!(caused(&"x".repeat(room + 1)).0, 18);
    }
}
