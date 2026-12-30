//! Call-local E2 details. The transport never consults last-error TLS.
use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::fmt::{self, Write};

use super::value::{self, Checked, Invalid, Wire, Writer};
use crate::BffiError;
use crate::JsErrorExt;

use super::allocations::{self, Kind};

pub const MAX_ERROR: usize = 1 << 20;
pub const COMPACT_ERROR: usize = 4096;

pub struct Failure {
    pub code: u32,
    pub bytes: Vec<u8>,
    pub(crate) stops_batch: bool,
}

pub struct Diagnostic<'a> {
    pub reason: &'a str,
    pub path: &'a str,
    pub limit: u64,
}

pub struct Detail<'a> {
    pub code: u32,
    pub category: &'a str,
    pub family: Option<&'a str>,
    pub name: &'a str,
    pub message: &'a str,
    pub payload: Option<&'a [u8]>,
    pub cause: Option<&'a str>,
    pub stage: &'a str,
    pub stack: Option<&'a str>,
    pub diagnostic: Option<Diagnostic<'a>>,
}

fn maybe_text(w: &mut Writer, text: Option<&str>, path: &str) -> Checked<()> {
    match text {
        Some(text) => w.text(text, path),
        None => ().write(w, path),
    }
}

impl Detail<'_> {
    fn write_into(&self, w: &mut Writer) -> Checked<()> {
        let p = "$.error";
        w.put(b"BFER\x02\0\0\0\0\0\0\0", p)?;
        w.record(10, p)?;
        u64::from(self.code).write(w, p)?;
        w.text(self.category, p)?;
        maybe_text(w, self.family, p)?;
        w.text(self.name, p)?;
        w.text(self.message, p)?;
        if let Some(payload) = self.payload {
            w.put(payload, p)?;
        } else {
            ().write(w, p)?;
        }
        maybe_text(w, self.cause, p)?;
        w.text(self.stage, p)?;
        maybe_text(w, self.stack, p)?;
        if let Some(diagnostic) = &self.diagnostic {
            w.record(3, p)?;
            w.text(diagnostic.reason, p)?;
            w.text(diagnostic.path, p)?;
            diagnostic.limit.write(w, p)?;
            w.leave();
        } else {
            ().write(w, p)?;
        }
        w.leave();
        let length = (w.bytes().len() - 12) as u32;
        w.patch_error_length(length);
        Ok(())
    }

    fn write(&self, maximum: usize) -> Checked<Vec<u8>> {
        let mut writer = Writer::with_kind(maximum, Kind::ErrorFrame);
        self.write_into(&mut writer)?;
        Ok(writer.finish())
    }

    pub fn encode(&self) -> Failure {
        match self.write(MAX_ERROR) {
            Ok(bytes) => Failure {
                code: self.code,
                bytes,
                stops_batch: false,
            },
            Err(error) => encoding(&error, self.stage, self.diagnostic.as_ref().map(|d| d.path)),
        }
    }
}

fn framework_detail<'a>(
    code: u32,
    stage: &'a str,
    reason: &'a str,
    path: &'a str,
    limit: u64,
) -> Detail<'a> {
    let name = match code {
        2 => "Panic",
        3 => "NullHandle",
        4 => "InvalidHandle",
        5 => "TableFull",
        6 => "InvalidTag",
        7 => "InvalidUtf8",
        8 => "NumberOutOfRange",
        9 => "NullPointer",
        10 => "BufferTooSmall",
        11 => "InvalidArgument",
        12 => "WrongThread",
        16 => "ReentrantCall",
        17 => "Cancelled",
        18 => "ResourceLimit",
        19 => "TransportError",
        _ => "Error",
    };
    Detail {
        code,
        category: "framework",
        family: None,
        name,
        message: reason,
        payload: None,
        cause: None,
        stage,
        stack: None,
        diagnostic: Some(Diagnostic {
            reason,
            path,
            limit,
        }),
    }
}

pub fn framework(code: u32, stage: &str, reason: &str, path: &str, limit: u64) -> Failure {
    let detail = framework_detail(code, stage, reason, path, limit);
    Failure {
        code,
        bytes: detail.write(COMPACT_ERROR).unwrap_or_default(),
        stops_batch: matches!(code, 2 | 18 | 19),
    }
}

pub(crate) fn compact<'a>(
    writer: &'a mut Writer,
    code: u32,
    stage: &str,
    reason: &str,
    path: &str,
) -> &'a [u8] {
    writer.reset();
    // Callers reserve COMPACT_ERROR for short internal diagnostics. Never
    // expose a partial frame if a future diagnostic exceeds that budget.
    if framework_detail(code, stage, reason, path, 0)
        .write_into(writer)
        .is_err()
    {
        writer.reset();
        if framework_detail(code, stage, "error detail unavailable", "$.error", 0)
            .write_into(writer)
            .is_err()
        {
            writer.reset();
        }
    }
    writer.bytes()
}

pub fn invalid(error: &Invalid, stage: &str, path: Option<&str>) -> Failure {
    framework(
        error.code,
        stage,
        error.reason,
        path.unwrap_or(&error.path),
        error.limit.unwrap_or(0) as u64,
    )
}

/// Encoding failed after entry. Keep budget failures distinct from invalid
/// producer output and preserve the row path for batch diagnostics.
pub fn encoding(error: &Invalid, stage: &str, path: Option<&str>) -> Failure {
    let path = path.unwrap_or(&error.path);
    match error.code {
        8 | 18 => {
            let reason = if error.path == "$.error" && error.reason == "bytes" {
                "error-bytes"
            } else {
                error.reason
            };
            framework(18, stage, reason, path, error.limit.unwrap_or(0) as u64)
        }
        _ => framework(19, stage, error.reason, path, 0),
    }
}

struct BoundedText(String);
impl Write for BoundedText {
    fn write_str(&mut self, value: &str) -> fmt::Result {
        if value.len() > MAX_ERROR - self.0.len() {
            return Err(fmt::Error);
        }
        let before = self.0.capacity();
        self.0.try_reserve(value.len()).map_err(|_| fmt::Error)?;
        allocations::growth(Kind::ErrorText, before, self.0.capacity());
        self.0.push_str(value);
        Ok(())
    }
}

#[doc(hidden)]
pub fn typed_stack(
    stack: bool,
    stage: &str,
    path: Option<&str>,
) -> Result<Option<String>, Failure> {
    let Some(trace) = stack.then(std::backtrace::Backtrace::capture) else {
        return Ok(None);
    };
    if trace.status() != std::backtrace::BacktraceStatus::Captured {
        return Ok(None);
    }
    let mut text = BoundedText(String::new());
    if write!(text, "{trace}").is_err() {
        return Err(framework(
            18,
            stage,
            "error-bytes",
            path.unwrap_or("$.error"),
            MAX_ERROR as u64,
        ));
    }
    Ok(Some(text.0))
}

pub fn converted(error: &BffiError, stage: &str, path: Option<&str>, stack: bool) -> Failure {
    let mut cause = BoundedText(String::new());
    if let Some(source) = &error.source
        && write!(cause, "{source}").is_err()
    {
        return framework(
            18,
            stage,
            "error-bytes",
            path.unwrap_or("$.error"),
            MAX_ERROR as u64,
        );
    }
    let rich = error.rich.as_deref();
    let code = error.status_u32();
    if code == 0 || code == 14 || code > 65535 {
        return framework(
            19,
            stage,
            "invalid application status",
            path.unwrap_or("$.error"),
            0,
        );
    }
    let name = rich
        .and_then(|r| r.variant.as_deref())
        .unwrap_or_else(|| error.to_js_name().as_str());
    let payload = rich
        .and_then(|r| r.payload.as_deref())
        .filter(|p| !p.is_empty());
    if let Some(payload) = payload {
        if payload.len() >= MAX_ERROR {
            return framework(
                18,
                stage,
                "error-bytes",
                path.unwrap_or("$.error"),
                MAX_ERROR as u64,
            );
        }
        if let Err(error) = value::validate_structural_record(payload) {
            return encoding(&error, stage, path);
        }
    }
    Detail {
        code,
        category: "converted",
        family: None,
        name,
        message: &error.message,
        payload,
        cause: error.source.as_ref().map(|_| cause.0.as_str()),
        stage,
        stack: if stack {
            rich.and_then(|r| r.backtrace.as_deref())
        } else {
            None
        },
        diagnostic: path.map(|path| Diagnostic {
            reason: "application",
            path,
            limit: 0,
        }),
    }
    .encode()
}

/// Typed-family producers supply a closed declaration and encode the selected
/// variant's fields in wire 3 with the shared Writer.
pub trait Family: super::schema::Named + 'static {
    fn failure(self, stage: &str, path: Option<&str>, stack: bool) -> Failure;
}

type EncodeFamily = fn(Box<dyn Any>, &str, Option<&str>, bool) -> Failure;

pub struct Registration {
    id: &'static str,
    ty: TypeId,
    encode: EncodeFamily,
}

impl Registration {
    pub fn of<T: Family>() -> Self {
        Self {
            id: T::ID,
            ty: TypeId::of::<T>(),
            encode: |error, stage, path, stack| match error.downcast::<T>() {
                Ok(error) => error.failure(stage, path, stack),
                Err(_) => framework(
                    19,
                    stage,
                    "incorrect error registration",
                    path.unwrap_or("$.error"),
                    0,
                ),
            },
        }
    }
}

#[derive(Default)]
pub struct Families(HashMap<TypeId, Registration>);

impl Families {
    pub fn from_entries(entries: impl IntoIterator<Item = Registration>) -> Self {
        Self(entries.into_iter().map(|entry| (entry.ty, entry)).collect())
    }

    pub fn descriptor<E: 'static>(&self) -> super::contract::Descriptor {
        use super::schema;
        match self.0.get(&TypeId::of::<E>()) {
            Some(entry) => schema::object([
                ("kind", schema::text("family")),
                ("id", schema::text(entry.id)),
            ]),
            None => schema::kind("converted"),
        }
    }

    pub fn encode<E: Into<BffiError> + 'static>(
        &self,
        error: E,
        stage: &str,
        path: Option<&str>,
        stack: bool,
    ) -> Failure {
        match self.0.get(&TypeId::of::<E>()) {
            Some(entry) => {
                allocations::growth(Kind::ErrorPayload, 0, size_of::<E>());
                (entry.encode)(Box::new(error), stage, path, stack)
            }
            None => converted(&error.into(), stage, path, stack),
        }
    }
}
