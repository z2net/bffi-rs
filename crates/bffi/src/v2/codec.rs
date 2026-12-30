//! Bounded typed codec. One reader budget per argument list, one writer per response.
use super::{
    Failure,
    error::{framework, limit},
};
use crate::types::wire::*;
pub type Checked<T> = Result<T, Failure>;
pub(super) const BYTES: usize = MAX_WIRE_PAYLOAD as usize;
pub(super) const NODES: usize = BOUNDED_NODES;
const CHILDREN: usize = BOUNDED_CHILDREN;
const DEPTH: usize = MAX_WIRE_DEPTH as usize;

fn fail(code: u32) -> Failure {
    framework(code, "sync.call")
}
pub fn invalid() -> Failure {
    fail(19)
}

#[derive(Default)]
pub struct Budget {
    stage: Option<&'static str>,
    bytes: usize,
    nodes: usize,
    depth: usize,
}
impl Budget {
    fn limit(&self, reason: &str, path: &str, max: usize) -> Failure {
        super::error::limit_at(reason, path, max, self.stage.unwrap_or("sync.call"))
    }
    pub fn at(stage: &'static str) -> Self {
        Self {
            stage: Some(stage),
            ..Self::default()
        }
    }
    fn charge(&mut self, n: usize, path: &str) -> Checked<()> {
        if n > BYTES - self.bytes {
            if path.starts_with("$.error") {
                return Err(framework(18, self.stage.unwrap_or("sync.call")));
            }
            return Err(self.limit("bytes", path, BYTES));
        }
        self.bytes += n;
        Ok(())
    }
    pub fn node(&mut self, path: &str) -> Checked<()> {
        if self.nodes == NODES {
            return Err(self.limit("nodes", path, NODES));
        }
        self.nodes += 1;
        Ok(())
    }
    fn enter(&mut self, n: usize, path: &str) -> Checked<()> {
        if self.depth == DEPTH {
            return Err(self.limit("depth", path, DEPTH));
        }
        if n > CHILDREN {
            return Err(self.limit("children", path, CHILDREN));
        }
        if n > NODES - self.nodes {
            return Err(self.limit("nodes", path, NODES));
        }
        self.depth += 1;
        Ok(())
    }
    /// # Safety
    /// A non-null pointer must point to an immutable C string valid throughout 'a.
    pub unsafe fn text<'a>(
        &mut self,
        _scope: &'a (),
        p: *const std::ffi::c_char,
        path: &str,
    ) -> Checked<&'a str> {
        self.node(path)?;
        if p.is_null() {
            return Err(fail(9));
        }
        let mut n = 0;
        loop {
            self.charge(1, path)?;
            // SAFETY: caller guarantees a terminator and readable bytes through it.
            if unsafe { *p.add(n) } == 0 {
                break;
            }
            n += 1;
        }
        // SAFETY: prefix was scanned above, and lives through the borrow.
        std::str::from_utf8(unsafe { std::slice::from_raw_parts(p.cast(), n) }).map_err(|_| fail(7))
    }
    /// # Safety
    /// Supply n readable immutable bytes throughout 'a, or null for empty.
    pub unsafe fn slice<'a>(
        &mut self,
        _scope: &'a (),
        p: *const u8,
        n: u64,
        path: &str,
    ) -> Checked<&'a [u8]> {
        let len = usize::try_from(n).map_err(|_| self.limit("bytes", path, BYTES))?;
        self.charge(len, path)?;
        if len == 0 {
            return Ok(&[]);
        }
        if p.is_null() {
            return Err(fail(9));
        }
        // SAFETY: caller guarantees the slice, checked non-null and bounded.
        Ok(unsafe { std::slice::from_raw_parts(p, len) })
    }
    pub fn decode<T: Typed>(&mut self, b: &[u8], path: &str) -> Checked<T> {
        let mut r = Reader { b, budget: self };
        let v = T::read(&mut r, path)?;
        if !r.b.is_empty() {
            return Err(invalid());
        }
        Ok(v)
    }
}

pub struct Reader<'a, 'b> {
    b: &'a [u8],
    budget: &'b mut Budget,
}
impl<'a> Reader<'a, '_> {
    fn take(&mut self, n: usize) -> Checked<&'a [u8]> {
        let (a, b) = self.b.split_at_checked(n).ok_or_else(invalid)?;
        self.b = b;
        Ok(a)
    }
    fn word<const N: usize>(&mut self) -> Checked<[u8; N]> {
        self.take(N)?.try_into().map_err(|_| invalid())
    }
    fn tag(&mut self, t: u8, path: &str) -> Checked<()> {
        self.budget.node(path)?;
        if self.word::<1>()? != [t] {
            return Err(invalid());
        }
        Ok(())
    }
    fn count(&mut self, t: u8, path: &str) -> Checked<usize> {
        self.tag(t, path)?;
        Ok(u32::from_le_bytes(self.word()?) as usize)
    }
    fn block(&mut self, t: u8, path: &str) -> Checked<&'a [u8]> {
        let n = self.count(t, path)?;
        self.take(n)
    }
    pub fn record(&mut self, path: &str) -> Checked<usize> {
        let n = self.count(TAG_RECORD, path)?;
        self.budget.enter(n, path)?;
        if n > self.b.len() {
            return Err(invalid());
        }
        Ok(n)
    }
    pub fn leave(&mut self) {
        self.budget.depth -= 1
    }
}
#[derive(Default)]
pub struct Writer {
    counting: bool,
    b: Vec<u8>,
    budget: Budget,
}
impl Writer {
    pub(super) fn error(stage: &'static str) -> Self {
        let mut w = Self::default();
        // Reserve E1 envelope and optional outer chunk before the payload.
        let chunk = usize::from(stage == "stream.item");
        w.budget.nodes = 13 + chunk;
        w.budget.depth = 1 + chunk;
        w.budget.stage = Some(stage);
        w.budget.bytes = BYTES - super::error::MAX_ERROR;
        w
    }
    pub(super) fn nodes(&self) -> usize {
        self.budget.nodes
    }
    pub(super) fn finish(self) -> Vec<u8> {
        self.b
    }
    fn put(&mut self, b: &[u8], path: &str) -> Checked<()> {
        self.budget.charge(b.len(), path)?;
        if self.counting {
            return Ok(());
        }
        self.b
            .try_reserve(b.len())
            .map_err(|_| framework(5, self.budget.stage.unwrap_or("sync.call")))?;
        self.b.extend_from_slice(b);
        Ok(())
    }
    fn tag(&mut self, t: u8, path: &str) -> Checked<()> {
        self.budget.node(path)?;
        self.put(&[t], path)
    }
    fn header(&mut self, t: u8, n: usize, path: &str) -> Checked<()> {
        self.tag(t, path)?;
        self.put(
            &u32::try_from(n)
                .map_err(|_| self.budget.limit("bytes", path, BYTES))?
                .to_le_bytes(),
            path,
        )
    }
    pub fn record(&mut self, n: usize, path: &str) -> Checked<()> {
        self.header(TAG_RECORD, n, path)?;
        self.budget.enter(n, path)
    }
    pub fn leave(&mut self) {
        self.budget.depth -= 1
    }
    pub fn text(&mut self, s: &str, path: &str) -> Checked<()> {
        self.header(TAG_STR, s.len(), path)?;
        self.put(s.as_bytes(), path)
    }
}
pub fn raw(bytes: Vec<u8>) -> Checked<u64> {
    if bytes.len() > BYTES {
        return Err(limit("bytes", "$.result", BYTES));
    }
    crate::build::runtime::store_bytes(bytes.into())
        .map(|h| h.as_u64())
        .map_err(|_| fail(5))
}
pub fn encode<T: Typed>(v: T) -> Checked<u64> {
    let mut w = Writer::default();
    v.write(&mut w, "$.result")?;
    raw(w.b)
}

// A counting pass owns no serialized bytes. The second pass may only spend
// its reservation, even for a handwritten Typed implementation.
pub(super) fn item<T: Typed>(v: &T, capacity: Option<usize>) -> Checked<(Vec<u8>, usize, usize)> {
    let cap = capacity.unwrap_or(BYTES - 10);
    let mut w = Writer {
        counting: capacity.is_none(),
        budget: Budget {
            stage: Some("stream.next"),
            bytes: BYTES - cap,
            depth: 1,
            nodes: 1,
        },
        ..Writer::default()
    };
    v.write(&mut w, "$.result")?;
    Ok((w.b, w.budget.nodes - 1, w.budget.bytes - (BYTES - cap)))
}
pub(super) fn frame<T: Typed>(v: T) -> Checked<Vec<u8>> {
    let mut w = Writer {
        budget: Budget::at("async.reject"),
        ..Writer::default()
    };
    v.write(&mut w, "$.result")?;
    Ok(w.finish())
}
impl Typed for () {
    fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
        r.tag(TAG_UNIT, p)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.tag(TAG_UNIT, p)
    }
}
pub trait Typed: Sized {
    fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self>;
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()>;
}
macro_rules! integer {
    ($t:ty,$wide:ty,$tag:expr) => {
        impl Typed for $t {
            fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
                r.tag($tag, p)?;
                Self::try_from(<$wide>::from_le_bytes(r.word()?)).map_err(|_| fail(8))
            }
            fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
                w.tag($tag, p)?;
                w.put(&<$wide>::from(*self).to_le_bytes(), p)
            }
        }
    };
}
integer!(i8, i32, TAG_I32);
integer!(i16, i32, TAG_I32);
integer!(i32, i32, TAG_I32);
integer!(u16, i32, TAG_I32);
integer!(i64, i64, TAG_I64);
integer!(u64, u64, TAG_U64);
// u8 occurs as a field, never as a sequence element (Vec<u8> is a byte block).
integer!(u8, i32, TAG_I32);
impl Typed for bool {
    fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
        r.tag(TAG_BOOL, p)?;
        match r.word()? {
            [0] => Ok(false),
            [1] => Ok(true),
            _ => Err(invalid()),
        }
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.tag(TAG_BOOL, p)?;
        w.put(&[u8::from(*self)], p)
    }
}
impl Typed for f64 {
    fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
        r.tag(TAG_F64, p)?;
        let x = Self::from_le_bytes(r.word()?);
        if x.is_nan() && x.to_bits() != Self::NAN.to_bits() {
            return Err(invalid());
        }
        Ok(x)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.tag(TAG_F64, p)?;
        w.put(
            &if self.is_nan() { Self::NAN } else { *self }.to_le_bytes(),
            p,
        )
    }
}
macro_rules! wide {
    ($t:ty) => {
        impl Typed for $t {
            fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
                let x = f64::read(r, p)?;
                let v = x as Self;
                if !x.is_nan() && f64::from(v).to_bits() == x.to_bits()
                    || x.is_nan() && f64::from(v).is_nan()
                {
                    Ok(v)
                } else {
                    Err(fail(8))
                }
            }
            fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
                f64::from(*self).write(w, p)
            }
        }
    };
}
wide!(u32);
wide!(f32);
impl Typed for String {
    fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
        Ok(std::str::from_utf8(r.block(TAG_STR, p)?)
            .map_err(|_| fail(7))?
            .to_owned())
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.text(self, p)
    }
}
impl<T: Typed> Typed for Option<T> {
    fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
        if r.b.first() == Some(&TAG_UNIT) {
            r.tag(TAG_UNIT, p)?;
            Ok(None)
        } else {
            T::read(r, p).map(Some)
        }
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        match self {
            None => w.tag(TAG_UNIT, p),
            Some(x) => x.write(w, p),
        }
    }
}
pub trait Element: Typed {}
macro_rules! elements{($($t:ty),*)=>{$(impl Element for $t{})*}}
elements!(
    i8,
    i16,
    i32,
    u16,
    u32,
    i64,
    u64,
    bool,
    f32,
    f64,
    String,
    Vec<u8>
);
impl Typed for Vec<u8> {
    fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
        Ok(r.block(TAG_BYTES, p)?.to_vec())
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.header(TAG_BYTES, self.len(), p)?;
        w.put(self, p)
    }
}
impl<T: Element> Typed for Vec<T> {
    fn read(r: &mut Reader<'_, '_>, p: &str) -> Checked<Self> {
        let n = r.count(TAG_SEQ, p)?;
        r.budget.enter(n, p)?;
        if n > r.b.len() {
            return Err(invalid());
        }
        let mut v = Vec::new();
        for i in 0..n {
            v.push(T::read(r, &format!("{p}[{i}]"))?)
        }
        r.leave();
        Ok(v)
    }
    fn write(&self, w: &mut Writer, p: &str) -> Checked<()> {
        w.header(TAG_SEQ, self.len(), p)?;
        w.budget.enter(self.len(), p)?;
        for (i, v) in self.iter().enumerate() {
            v.write(w, &format!("{p}[{i}]"))?
        }
        w.leave();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_remaining_credits() {
        let mut b = Budget {
            bytes: BYTES - 6,
            nodes: NODES - 3,
            depth: DEPTH - 1,
            stage: None,
        };
        let p = "$.params.b";
        assert!(b.charge(2, "$.params.a").is_ok() && b.charge(4, p).is_ok());
        assert!(b.node(p).is_ok() && b.enter(2, p).is_ok());
        for (result, reason) in [(b.charge(1, p), "bytes"), (b.enter(0, p), "depth")] {
            assert!(
                matches!(result,Err(Failure(18,bytes)) if bytes==limit(reason,p,if reason=="bytes"{BYTES}else{DEPTH}).1)
            );
        }
        b.depth = 0;
        assert!(
            matches!(b.enter(CHILDREN+1,p),Err(Failure(18,v)) if v==limit("children",p,CHILDREN).1)
        );
        assert!(b.node(p).is_ok());
        assert!(matches!(b.enter(2,p),Err(Failure(18,v)) if v==limit("nodes",p,NODES).1));
    }
    #[test]
    fn signedness_and_negative_zero_have_fixed_tags() {
        let mut w = Writer::default();
        assert!((-1i8).write(&mut w, "$").is_ok());
        assert!(1u64.write(&mut w, "$").is_ok());
        assert!((-0f32).write(&mut w, "$").is_ok());
        assert_eq!(
            w.b,
            [
                1, 255, 255, 255, 255, 10, 1, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 128
            ]
        );
    }
}
