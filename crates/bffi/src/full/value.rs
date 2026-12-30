//! Wire 3 primitives and owned values. Borrowed arguments come from Reader
//! and are tied to the input slice. Application handles require a separate
//! validated callback slot and have no Wire implementation.
use std::collections::{HashMap, HashSet};
use std::hash::Hash;
use std::num::*;
use std::time::Duration;

use super::contract::{DEPTH, WIRE_BYTES, WIRE_CHILDREN, WIRE_NODES};
use crate::types::CopiedBuf;
use crate::types::wire::*;

use super::allocations::{self, Kind};

pub const FIXED: u8 = 12;
pub const TUPLE: u8 = 13;
pub const MAP: u8 = 14;
pub const SET: u8 = 15;
pub const NONZERO: u8 = 16;
pub const DURATION: u8 = 17;
pub const HANDLE: u8 = 18;

#[derive(Debug)]
pub struct Invalid {
    pub code: u32,
    pub reason: &'static str,
    pub path: String,
    pub limit: Option<usize>,
}

impl Invalid {
    pub(crate) fn status(code: u32, path: &str, reason: &'static str) -> Self {
        Self {
            code,
            reason,
            path: path.into(),
            limit: None,
        }
    }

    pub fn shape(path: &str, reason: &'static str) -> Self {
        Self {
            code: 11,
            reason,
            path: path.into(),
            limit: None,
        }
    }

    pub fn bound(path: &str, reason: &'static str, max: usize) -> Self {
        Self {
            code: 8,
            reason,
            path: path.into(),
            limit: Some(max),
        }
    }
}

pub type Checked<T> = Result<T, Invalid>;

#[derive(Default)]
struct Budget {
    nodes: usize,
    depth: usize,
}

impl Budget {
    fn node(&mut self, path: &str) -> Checked<()> {
        if self.nodes == WIRE_NODES {
            return Err(Invalid::bound(path, "nodes", WIRE_NODES));
        }
        self.nodes += 1;
        Ok(())
    }

    fn enter(&mut self, count: usize, path: &str) -> Checked<()> {
        if self.depth == DEPTH {
            return Err(Invalid::bound(path, "depth", DEPTH));
        }
        if count > WIRE_CHILDREN {
            return Err(Invalid::bound(path, "children", WIRE_CHILDREN));
        }
        if count > WIRE_NODES - self.nodes {
            return Err(Invalid::bound(path, "nodes", WIRE_NODES));
        }
        self.depth += 1;
        Ok(())
    }
}

pub struct Reader<'a> {
    input: &'a [u8],
    budget: Budget,
}

impl<'a> Reader<'a> {
    pub fn new(input: &'a [u8], max: usize, path: &str) -> Checked<Self> {
        if input.len() > max {
            return Err(Invalid::bound(path, "bytes", max));
        }
        Ok(Self {
            input,
            budget: Budget::default(),
        })
    }

    pub(crate) fn nodes(&self) -> usize {
        self.budget.nodes
    }

    pub(crate) fn in_chunk(&mut self) {
        self.budget.depth = 1;
    }

    pub fn finish(self, path: &str) -> Checked<()> {
        if !self.input.is_empty() {
            return Err(Invalid::shape(path, "trailing frame bytes"));
        }
        Ok(())
    }

    pub fn peek(&self) -> Option<u8> {
        self.input.first().copied()
    }

    pub fn remaining(&self) -> &'a [u8] {
        self.input
    }

    pub fn take(&mut self, count: usize, path: &str) -> Checked<&'a [u8]> {
        let (part, rest) = self
            .input
            .split_at_checked(count)
            .ok_or_else(|| Invalid::shape(path, "truncated frame"))?;
        self.input = rest;
        Ok(part)
    }

    fn word<const N: usize>(&mut self, path: &str) -> Checked<[u8; N]> {
        self.take(N, path)?
            .try_into()
            .map_err(|_| Invalid::shape(path, "truncated word"))
    }

    pub fn tag(&mut self, tag: u8, path: &str) -> Checked<()> {
        self.budget.node(path)?;
        if self.word::<1>(path)? != [tag] {
            return Err(Invalid::shape(path, "unexpected tag"));
        }
        Ok(())
    }

    pub fn container(&mut self, tag: u8, stride: usize, path: &str) -> Checked<usize> {
        self.tag(tag, path)?;
        let count = u32::from_le_bytes(self.word(path)?) as usize;
        let children = count
            .checked_mul(stride)
            .ok_or_else(|| Invalid::bound(path, "children", WIRE_CHILDREN))?;
        self.budget.enter(children, path)?;
        if children > self.input.len() {
            return Err(Invalid::shape(path, "truncated container"));
        }
        Ok(count)
    }

    pub fn record(&mut self, count: usize, path: &str) -> Checked<()> {
        exact(self.container(TAG_RECORD, 1, path)?, count, path)
    }

    pub fn leave(&mut self) {
        self.budget.depth -= 1;
    }

    pub fn block(&mut self, tag: u8, path: &str) -> Checked<&'a [u8]> {
        self.tag(tag, path)?;
        let len = u32::from_le_bytes(self.word(path)?) as usize;
        self.take(len, path)
    }

    pub fn text(&mut self, cstring: bool, path: &str) -> Checked<&'a str> {
        let bytes = self.block(TAG_STR, path)?;
        if cstring && bytes.contains(&0) {
            return Err(Invalid::shape(path, "interior NUL"));
        }
        std::str::from_utf8(bytes).map_err(|_| Invalid {
            code: 7,
            reason: "invalid UTF-8",
            path: path.into(),
            limit: None,
        })
    }

    pub fn callback_ticket(&mut self, path: &str) -> Checked<NonZeroU64> {
        self.tag(HANDLE, path)?;
        NonZeroU64::new(u64::from_le_bytes(self.word(path)?))
            .ok_or_else(|| Invalid::status(3, path, "null callback ticket"))
    }
}

pub struct Writer {
    output: Vec<u8>,
    max: usize,
    temporary: usize,
    kind: Kind,
    budget: Budget,
}

impl Writer {
    pub fn new(max: usize) -> Self {
        Self::with_kind(max, Kind::Frame)
    }

    pub(crate) fn with_kind(max: usize, kind: Kind) -> Self {
        Self {
            output: Vec::new(),
            max,
            temporary: 0,
            kind,
            budget: Budget::default(),
        }
    }

    #[doc(hidden)]
    pub fn error_payload(max: usize) -> Self {
        Self::with_kind(max, Kind::ErrorPayload)
    }

    pub fn finish(self) -> Vec<u8> {
        self.output
    }

    /// Reserve the bounded frame destination before admitting application code.
    pub fn reserve(max: usize, path: &str) -> Checked<Self> {
        let mut writer = Self::new(max);
        writer
            .output
            .try_reserve_exact(max)
            .map_err(|_| allocation(path))?;
        allocations::growth(writer.kind, 0, writer.output.capacity());
        Ok(writer)
    }

    pub(crate) fn from_reserved(output: Vec<u8>, max: usize) -> Self {
        debug_assert!(output.is_empty() && output.capacity() >= max);
        Self {
            output,
            ..Self::new(max)
        }
    }

    pub(crate) fn reset(&mut self) {
        self.output.clear();
        self.temporary = 0;
        self.budget = Budget::default();
    }

    pub(crate) fn bytes(&self) -> &[u8] {
        &self.output
    }

    pub(crate) fn patch_error_length(&mut self, length: u32) {
        self.output[8..12].copy_from_slice(&length.to_le_bytes());
    }

    pub fn put(&mut self, bytes: &[u8], path: &str) -> Checked<()> {
        if bytes.len() > self.max - self.output.len() - self.temporary {
            return Err(Invalid::bound(path, "bytes", self.max));
        }
        let before = self.output.capacity();
        self.output
            .try_reserve(bytes.len())
            .map_err(|_| allocation(path))?;
        allocations::growth(self.kind, before, self.output.capacity());
        self.output.extend_from_slice(bytes);
        Ok(())
    }

    pub fn tag(&mut self, tag: u8, path: &str) -> Checked<()> {
        self.budget.node(path)?;
        self.put(&[tag], path)
    }

    fn header(&mut self, tag: u8, len: usize, path: &str) -> Checked<()> {
        let len = u32::try_from(len).map_err(|_| Invalid::bound(path, "bytes", self.max))?;
        self.tag(tag, path)?;
        self.put(&len.to_le_bytes(), path)
    }

    pub fn container(&mut self, tag: u8, count: usize, stride: usize, path: &str) -> Checked<()> {
        let children = count
            .checked_mul(stride)
            .ok_or_else(|| Invalid::bound(path, "children", WIRE_CHILDREN))?;
        self.budget.enter(children, path)?;
        self.header(tag, count, path)
    }

    pub fn record(&mut self, count: usize, path: &str) -> Checked<()> {
        self.container(TAG_RECORD, count, 1, path)
    }

    pub fn leave(&mut self) {
        self.budget.depth -= 1
    }

    pub fn block(&mut self, tag: u8, bytes: &[u8], path: &str) -> Checked<()> {
        self.header(tag, bytes.len(), path)?;
        self.put(bytes, path)
    }

    pub fn text(&mut self, text: &str, path: &str) -> Checked<()> {
        self.block(TAG_STR, text.as_bytes(), path)
    }

    fn key<K: Key>(&mut self, value: &K, path: &str) -> Checked<Vec<u8>> {
        let mut key = Self::with_kind(
            self.max - self.output.len() - self.temporary,
            Kind::CanonicalKey,
        );
        value.write(&mut key, path)?;
        let n = key.budget.nodes;
        if n > WIRE_NODES - self.budget.nodes {
            return Err(Invalid::bound(path, "nodes", WIRE_NODES));
        }
        self.budget.nodes += n;
        let bytes = key.finish();
        self.temporary += bytes.len();
        Ok(bytes)
    }
}

fn allocation(path: &str) -> Invalid {
    Invalid {
        code: 18,
        reason: "allocation",
        path: path.into(),
        limit: None,
    }
}

pub fn exact(got: usize, want: usize, path: &str) -> Checked<()> {
    if got != want {
        return Err(Invalid::shape(path, "wrong container length"));
    }
    Ok(())
}

pub fn at(path: &str, index: usize) -> String {
    format!("{path}[{index}]")
}

pub trait Wire: Sized {
    fn read(reader: &mut Reader<'_>, path: &str) -> Checked<Self>;
    fn write(&self, writer: &mut Writer, path: &str) -> Checked<()>;
}

/// The fallible Wire 3 item codec uses its bounded writer. This profile
/// has no legacy encoder and does not enable the stream runtime.
pub type StreamItem = Writer;
impl crate::types::stream_item::ItemWriter for Writer {
    type Result = Checked<()>;
}

#[doc(hidden)]
pub fn owned_view<T: ToOwned + ?Sized>(value: &T) -> T::Owned {
    let owned = value.to_owned();
    allocations::growth(Kind::DecodedValue, 0, std::mem::size_of_val(value));
    owned
}

pub fn write_item<T: crate::BffiStreamItem<StreamItem>>(
    value: &T,
    writer: &mut Writer,
) -> Checked<()> {
    value.encode_into(writer)
}

macro_rules! stream_item {
    ($($ty:ty),+ $(,)?) => {$(
        impl crate::BffiStreamItem<StreamItem> for $ty {
            fn encode_into(&self, writer: &mut Writer) -> Checked<()> {
                self.write(writer, "$.item")
            }
        }
    )+};
}

stream_item!(
    i8,
    i16,
    i32,
    i64,
    u8,
    u16,
    u32,
    u64,
    f32,
    f64,
    bool,
    String,
    CopiedBuf,
    Vec<u8>,
    Duration,
    std::num::NonZeroI8,
    std::num::NonZeroI16,
    std::num::NonZeroI32,
    std::num::NonZeroI64,
    std::num::NonZeroU8,
    std::num::NonZeroU16,
    std::num::NonZeroU32,
    std::num::NonZeroU64
);

impl<T: Element> crate::BffiStreamItem<StreamItem> for Vec<T> {
    fn encode_into(&self, writer: &mut Writer) -> Checked<()> {
        self.write(writer, "$.item")
    }
}
impl<T: Wire, const N: usize> crate::BffiStreamItem<StreamItem> for [T; N] {
    fn encode_into(&self, writer: &mut Writer) -> Checked<()> {
        self.write(writer, "$.item")
    }
}
impl<K: Key, V: Wire> crate::BffiStreamItem<StreamItem> for HashMap<K, V> {
    fn encode_into(&self, writer: &mut Writer) -> Checked<()> {
        self.write(writer, "$.item")
    }
}
impl<K: Key> crate::BffiStreamItem<StreamItem> for HashSet<K> {
    fn encode_into(&self, writer: &mut Writer) -> Checked<()> {
        self.write(writer, "$.item")
    }
}

pub fn encode<T: Wire>(value: &T, max: usize, path: &str) -> Checked<Vec<u8>> {
    let mut writer = Writer::new(max.min(WIRE_BYTES));
    value.write(&mut writer, path)?;
    Ok(writer.finish())
}

pub fn decode<T: Wire>(input: &[u8], max: usize, path: &str) -> Checked<T> {
    let mut reader = Reader::new(input, max.min(WIRE_BYTES), path)?;
    let value = T::read(&mut reader, path)?;
    reader.finish(path)?;
    Ok(value)
}

macro_rules! int {
    ($ty:ty, $wide:ty, $tag:expr) => {
        impl Wire for $ty {
            fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
                r.tag($tag, p)?;
                Self::try_from(<$wide>::from_le_bytes(r.word(p)?)).map_err(|_| Invalid {
                    code: 8,
                    reason: "integer range",
                    path: p.into(),
                    limit: None,
                })
            }
            fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
                w.tag($tag, p)?;
                w.put(&<$wide>::from(*self).to_le_bytes(), p)
            }
        }
    };
}
int!(i8, i32, TAG_I32);
int!(i16, i32, TAG_I32);
int!(i32, i32, TAG_I32);
int!(u8, i32, TAG_I32);
int!(u16, i32, TAG_I32);
int!(i64, i64, TAG_I64);
int!(u64, u64, TAG_U64);

impl Wire for () {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        r.tag(TAG_UNIT, p)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.tag(TAG_UNIT, p)
    }
}

impl Wire for bool {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        r.tag(TAG_BOOL, p)?;
        match r.word(p)? {
            [0] => Ok(false),
            [1] => Ok(true),
            _ => Err(Invalid::shape(p, "invalid bool")),
        }
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.tag(TAG_BOOL, p)?;
        w.put(&[u8::from(*self)], p)
    }
}

const NAN: u64 = 0x7ff8_0000_0000_0000;

impl Wire for f64 {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        r.tag(TAG_F64, p)?;
        let bits = u64::from_le_bytes(r.word(p)?);
        let value = Self::from_bits(bits);
        if value.is_nan() && bits != NAN {
            return Err(Invalid::shape(p, "noncanonical NaN"));
        }
        Ok(value)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.tag(TAG_F64, p)?;
        let bits = if self.is_nan() { NAN } else { self.to_bits() };
        w.put(&bits.to_le_bytes(), p)
    }
}

macro_rules! widened {
    ($ty:ty, $accept_nan:expr) => {
        impl Wire for $ty {
            fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
                let wide = f64::read(r, p)?;
                let value = wide as Self;
                if f64::from(value).to_bits() != wide.to_bits() && !($accept_nan && wide.is_nan()) {
                    return Err(Invalid::shape(p, "noncanonical scalar"));
                }
                Ok(value)
            }
            fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
                f64::from(*self).write(w, p)
            }
        }
    };
}
widened!(f32, true);
widened!(u32, false);

impl Wire for String {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        let text = r.text(false, p)?.to_owned();
        allocations::growth(Kind::DecodedValue, 0, text.capacity());
        Ok(text)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.text(self, p)
    }
}

impl Wire for CopiedBuf {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        Ok(Self::from_vec(Vec::<u8>::read(r, p)?))
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.block(TAG_BYTES, self.as_slice(), p)
    }
}

pub trait Element: Wire {}
macro_rules! elements { ($($ty:ty),+) => { $(impl Element for $ty {})+ }; }
elements!(
    i8,
    i16,
    i32,
    i64,
    u16,
    u32,
    u64,
    f32,
    f64,
    bool,
    String,
    CopiedBuf,
    Vec<u8>,
    Duration
);

impl Wire for Vec<u8> {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        let bytes = r.block(TAG_BYTES, p)?.to_vec();
        allocations::growth(Kind::DecodedValue, 0, bytes.capacity());
        Ok(bytes)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.block(TAG_BYTES, self, p)
    }
}

impl<T: Element> Wire for Vec<T> {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        let count = r.container(TAG_SEQ, 1, p)?;
        let values = read_many(r, count, p)?;
        r.leave();
        Ok(values)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        write_many(w, TAG_SEQ, self, p)
    }
}
impl<T: Element> Element for Vec<T> {}

impl<T: Wire> Wire for Option<T> {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        if r.peek() == Some(TAG_UNIT) {
            r.tag(TAG_UNIT, p)?;
            Ok(None)
        } else {
            T::read(r, p).map(Some)
        }
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        match self {
            Some(value) => value.write(w, p),
            None => w.tag(TAG_UNIT, p),
        }
    }
}
impl<T: Wire> Element for Option<T> {}

fn read_many<T: Wire>(r: &mut Reader<'_>, count: usize, path: &str) -> Checked<Vec<T>> {
    let mut values = Vec::new();
    values
        .try_reserve_exact(count)
        .map_err(|_| allocation(path))?;
    if std::mem::size_of::<T>() != 0 {
        allocations::growth(
            Kind::DecodedValue,
            0,
            values.capacity() * std::mem::size_of::<T>(),
        );
    }
    for i in 0..count {
        values.push(T::read(r, &at(path, i))?);
    }
    Ok(values)
}

fn write_many<T: Wire>(w: &mut Writer, tag: u8, values: &[T], path: &str) -> Checked<()> {
    w.container(tag, values.len(), 1, path)?;
    for (i, value) in values.iter().enumerate() {
        value.write(w, &at(path, i))?;
    }
    w.leave();
    Ok(())
}

impl<T: Wire, const N: usize> Wire for [T; N] {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        let count = r.container(FIXED, 1, p)?;
        exact(count, N, p)?;
        let values = read_many(r, count, p)?;
        r.leave();
        values
            .try_into()
            .map_err(|_| Invalid::shape(p, "wrong fixed length"))
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        write_many(w, FIXED, self, p)
    }
}
impl<T: Wire, const N: usize> Element for [T; N] {}

macro_rules! tuples {
    ([$($ty:ident:$i:tt),*] $next:ident:$n:tt $($tail:tt)*) => {
        tuples!(@one $($ty:$i,)* $next:$n);
        tuples!([$($ty:$i,)* $next:$n] $($tail)*);
    };
    ([$($done:tt)*]) => {};
    (@one $($ty:ident:$i:tt),+) => {
        impl<$($ty: Wire),+> Wire for ($($ty,)+) {
            fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
                let count = 0 $(+ { let _ = stringify!($ty); 1 })+;
                exact(r.container(TUPLE, 1, p)?, count, p)?;
                let tuple = ($($ty::read(r, &at(p, $i))?,)+);
                r.leave();
                Ok(tuple)
            }
            fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
                let count = 0 $(+ { let _ = stringify!($ty); 1 })+;
                w.container(TUPLE, count, 1, p)?;
                $(self.$i.write(w, &at(p, $i))?;)+
                w.leave();
                Ok(())
            }
        }
        impl<$($ty: Wire),+> Element for ($($ty,)+) {}
        impl<$($ty: Wire),+> crate::BffiStreamItem<StreamItem> for ($($ty,)+) {
            fn encode_into(&self, writer: &mut Writer) -> Checked<()> { self.write(writer, "$.item") }
        }
    };
}
tuples!([] A:0 B:1 C:2 D:3 E:4 F:5 G:6 H:7 I:8 J:9 K:10 L:11 M:12 N:13 O:14 P:15
    Q:16 R:17 S:18 T:19 U:20 V:21 W:22 X:23 Y:24 Z:25 Aa:26 Ab:27 Ac:28 Ad:29 Ae:30 Af:31);

mod sealed {
    pub trait Key {}
}
pub trait Key: Wire + Eq + Hash + sealed::Key {}
macro_rules! keys { ($($ty:ty),+) => { $(impl sealed::Key for $ty {} impl Key for $ty {})+ }; }
keys!(String, bool, i8, i16, i32, i64, u8, u16, u32, u64);

macro_rules! nonzero {
    ($($ty:ty => $prim:ty),+) => {$(
        impl Wire for $ty {
            fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
                r.tag(NONZERO, p)?;
                Self::new(<$prim>::read(r, p)?).ok_or_else(|| Invalid::bound(p, "nonzero", 1))
            }
            fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
                w.tag(NONZERO, p)?;
                self.get().write(w, p)
            }
        }
        impl Element for $ty {}
        impl sealed::Key for $ty {}
        impl Key for $ty {}
    )+};
}
nonzero!(NonZeroI8 => i8, NonZeroI16 => i16, NonZeroI32 => i32, NonZeroI64 => i64,
    NonZeroU8 => u8, NonZeroU16 => u16, NonZeroU32 => u32, NonZeroU64 => u64);

impl Wire for Duration {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        r.tag(DURATION, p)?;
        let secs = u64::from_le_bytes(r.word(p)?);
        let nanos = u32::from_le_bytes(r.word(p)?);
        if nanos >= 1_000_000_000 {
            return Err(Invalid::bound(p, "nanosecond range", 999_999_999));
        }
        Ok(Self::new(secs, nanos))
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.tag(DURATION, p)?;
        w.put(&self.as_secs().to_le_bytes(), p)?;
        w.put(&self.subsec_nanos().to_le_bytes(), p)
    }
}

fn read_key<'a, K: Key>(
    r: &mut Reader<'a>,
    previous: &mut Option<&'a [u8]>,
    p: &str,
) -> Checked<K> {
    let tail = r.remaining();
    let key = K::read(r, p)?;
    let bytes = &tail[..tail.len() - r.remaining().len()];
    if previous.is_some_and(|prev| prev >= bytes) {
        return Err(Invalid::shape(p, "unordered or duplicate key"));
    }
    *previous = Some(bytes);
    Ok(key)
}

fn sorted_keys<'a, K: Key + 'a, V>(
    entries: impl ExactSizeIterator<Item = (&'a K, V)>,
    w: &mut Writer,
    path: &str,
) -> Checked<Vec<(Vec<u8>, V)>> {
    let mut keys = Vec::new();
    keys.try_reserve_exact(entries.len())
        .map_err(|_| allocation(path))?;
    allocations::growth(
        Kind::CanonicalKey,
        0,
        keys.capacity() * std::mem::size_of::<(Vec<u8>, V)>(),
    );
    for (key, value) in entries {
        keys.push((w.key(key, path)?, value));
    }
    keys.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    if keys.windows(2).any(|pair| pair[0].0 == pair[1].0) {
        return Err(Invalid::shape(path, "duplicate key"));
    }
    Ok(keys)
}

impl<K: Key, V: Wire> Wire for HashMap<K, V> {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        let count = r.container(MAP, 2, p)?;
        let mut result = Self::new();
        result.try_reserve(count).map_err(|_| allocation(p))?;
        let mut previous = None;
        for index in 0..count {
            let path = at(p, index);
            let key = read_key(r, &mut previous, &format!("{path}.key"))?;
            let value = V::read(r, &format!("{path}.value"))?;
            if result.insert(key, value).is_some() {
                return Err(Invalid::shape(&path, "duplicate key"));
            }
        }
        r.leave();
        Ok(result)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.container(MAP, self.len(), 2, p)?;
        for (index, (key, value)) in sorted_keys(self.iter(), w, p)?.into_iter().enumerate() {
            w.put(&key, &at(p, index))?;
            value.write(w, &at(p, index))?;
        }
        w.leave();
        Ok(())
    }
}
impl<K: Key, V: Wire> Element for HashMap<K, V> {}

impl<K: Key> Wire for HashSet<K> {
    fn read(r: &mut Reader<'_>, p: &str) -> Checked<Self> {
        let count = r.container(SET, 1, p)?;
        let mut result = Self::new();
        result.try_reserve(count).map_err(|_| allocation(p))?;
        let mut previous = None;
        for index in 0..count {
            let path = at(p, index);
            if !result.insert(read_key(r, &mut previous, &path)?) {
                return Err(Invalid::shape(&path, "duplicate key"));
            }
        }
        r.leave();
        Ok(result)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.container(SET, self.len(), 1, p)?;
        for (index, (key, ())) in sorted_keys(self.iter().map(|key| (key, ())), w, p)?
            .into_iter()
            .enumerate()
        {
            w.put(&key, &at(p, index))?;
        }
        w.leave();
        Ok(())
    }
}
impl<K: Key> Element for HashSet<K> {}

pub(crate) fn validate_structural_record(bytes: &[u8]) -> Checked<()> {
    structural_record_nodes(bytes, false).map(drop)
}

pub(crate) fn error_nodes(bytes: &[u8]) -> Checked<usize> {
    structural_record_nodes(
        bytes
            .get(12..)
            .ok_or_else(|| Invalid::shape("$.error", "missing E2 body"))?,
        true,
    )
}

pub(super) fn structural(r: &mut Reader<'_>, p: &str, extended: bool) -> Checked<()> {
    match r.peek() {
        Some(TAG_RECORD | TAG_SEQ) => {
            let tag = r.peek().ok_or_else(|| Invalid::shape(p, "missing tag"))?;
            let count = r.container(tag, 1, p)?;
            for _ in 0..count {
                structural(r, p, extended)?;
            }
            r.leave();
            Ok(())
        }
        Some(tag @ (FIXED | TUPLE | MAP | SET)) if extended => {
            let stride = if tag == MAP { 2 } else { 1 };
            let count = r.container(tag, stride, p)?;
            for _ in 0..count * stride {
                structural(r, p, true)?;
            }
            r.leave();
            Ok(())
        }
        Some(NONZERO) if extended => {
            r.tag(NONZERO, p)?;
            structural(r, p, true)
        }
        Some(DURATION) if extended => Duration::read(r, p).map(drop),
        Some(TAG_UNIT) => <()>::read(r, p),
        Some(TAG_BOOL) => bool::read(r, p).map(drop),
        Some(TAG_I32) => i32::read(r, p).map(drop),
        Some(TAG_I64) => i64::read(r, p).map(drop),
        Some(TAG_U64) => u64::read(r, p).map(drop),
        Some(TAG_F64) => f64::read(r, p).map(drop),
        Some(TAG_STR) => r.text(false, p).map(|_| ()),
        Some(TAG_BYTES) => r.block(TAG_BYTES, p).map(|_| ()),
        _ => Err(Invalid::shape(p, "invalid structural tag")),
    }
}
fn structural_record_nodes(bytes: &[u8], extended: bool) -> Checked<usize> {
    let path = "$.error.payload";
    let mut reader = Reader::new(bytes, super::error::MAX_ERROR, path)?;
    if reader.peek() != Some(TAG_RECORD) {
        return Err(Invalid::shape(path, "expected structural record"));
    }
    if extended {
        reader.in_chunk();
    }
    structural(&mut reader, path, extended)?;
    let nodes = reader.nodes();
    reader.finish(path)?;
    Ok(nodes)
}
