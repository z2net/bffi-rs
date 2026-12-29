//! The macro supplies typed bodies. All calls share the owner ledger and read loans.
use super::*;
use crate::types::wire::TAG_UNIT;
const STAGE: &str = "sync.call";
const SIZE: usize = 4120;
#[derive(Clone, Copy)]
pub struct Getter {
    pub id: &'static str,
    pub repr: &'static str,
    pub read: fn(&instance::Value) -> Result<u64, Failure>,
}
#[derive(Clone, Copy)]
pub(super) struct BoundGetter {
    pub kind: u32,
    pub read: fn(&instance::Value) -> Result<u64, Failure>,
}
pub struct GetterTable {
    pub class: &'static str,
    pub rows: &'static [Getter],
}
pub(super) fn kind(repr: &str) -> Result<u32, &'static str> {
    [
        "bool", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64",
    ]
    .iter()
    .position(|r| *r == repr)
    .map(|i| 17 + i as u32)
    .ok_or("unknown scalar")
}
fn canonical(k: u32, b: u64) -> bool {
    match k {
        16 => b == 0,
        17 => b <= 1,
        18 => b as i8 as u64 == b,
        19 => b as i16 as u64 == b,
        20 => b as i32 as u64 == b,
        21 | 25 => true,
        22 => b <= 255,
        23 => b <= 65535,
        24 => b <= u32::MAX as u64,
        26 | 27 => {
            let x = f64::from_bits(b);
            if x.is_nan() {
                b == 0x7ff8000000000000
            } else {
                k == 27 || f64::from(x as f32).to_bits() == b
            }
        }
        _ => false,
    }
}
pub fn guard_export(f: impl FnOnce() -> u32) -> u32 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or_else(|payload| {
        std::mem::forget(payload);
        2
    })
}
fn valid_address(address: usize) -> bool {
    address.is_multiple_of(8) && address.checked_add(SIZE).is_some()
}
/// # Safety
/// The caller must keep the initialized region exclusive and stable until return.
pub unsafe fn scalar_export(reply: *mut u8, capacity: u32, work: impl FnOnce() -> u32) -> u32 {
    guard_export(|| {
        if capacity < SIZE as u32 {
            return 10;
        }
        if capacity > SIZE as u32 {
            return 11;
        }
        if reply.is_null() {
            return 9;
        }
        if !valid_address(reply.addr()) {
            return 11;
        }
        // SAFETY: trusted caller, checked address and capacity. No borrow spans work.
        if unsafe { reply.cast::<[u8; 24]>().read() } != [0; 24] {
            return 11;
        }
        work()
    })
}

fn framework(bytes: &[u8], code: u32, stack: bool) -> Checked<bool> {
    let p = "$.error";
    let mut r = Reader::new(bytes, 1 << 20, p)?;
    if r.take(8, p)? != b"BFER\x02\0\0\0"
        || r.take(4, p)? != ((bytes.len() - 12) as u32).to_le_bytes()
    {
        return Ok(false);
    }
    r.record(10, p)?;
    if u64::read(&mut r, p)? != u64::from(code) || r.text(false, p)? != "framework" {
        return Ok(false);
    }
    r.tag(TAG_UNIT, p)?;
    r.text(false, p)?;
    r.text(false, p)?;
    r.tag(TAG_UNIT, p)?;
    if r.peek() == Some(TAG_UNIT) {
        r.tag(TAG_UNIT, p)?;
    } else {
        r.text(false, p)?;
    }
    if r.text(false, p)? != STAGE {
        return Ok(false);
    }
    if r.peek() == Some(TAG_UNIT) {
        r.tag(TAG_UNIT, p)?;
    } else if stack {
        r.text(false, p)?;
    } else {
        return Ok(false);
    }
    if r.peek() == Some(TAG_UNIT) {
        r.tag(TAG_UNIT, p)?;
    } else {
        r.record(3, p)?;
        r.text(false, p)?;
        r.text(false, p)?;
        u64::read(&mut r, p)?;
        r.leave();
    }
    r.leave();
    r.finish(p)?;
    Ok(true)
}

impl Runtime {
    /// # Safety
    /// Only called after scalar_export validates the caller's exclusive reply.
    pub unsafe fn scalar_direct(
        &self,
        owner: u64,
        index: u32,
        reply: *mut u8,
        body: impl FnOnce() -> Checked<u64>,
    ) -> u32 {
        self.scalar(owner, reply, |token| {
            let k = self
                .scalar_directs
                .get(index as usize)
                .copied()
                .filter(|&k| k != 0)
                .ok_or_else(|| reason(11, STAGE, "$.index"))?;
            let _scope = OwnerScope::enter(token);
            Ok((k, body().map_err(|e| error::invalid(&e, STAGE, None))?))
        })
    }
    /// # Safety
    /// Only called after scalar_export validates the caller's exclusive reply.
    pub unsafe fn scalar_get(&self, owner: u64, index: u32, this: u64, reply: *mut u8) -> u32 {
        self.scalar(owner, reply, |token| {
            let (route, g) = (index as usize)
                .checked_sub(self.bindings.len())
                .and_then(|i| self.class_routes.get(i))
                .and_then(|r| Some((r, r.getter?)))
                .ok_or_else(|| reason(11, STAGE, "$.index"))?;
            if this == 0 {
                return Err(reason(11, STAGE, "$.self"));
            }
            let _scope = OwnerScope::enter(token);
            let bits = self
                .instance_read(token, route.class, this, g.read)
                .map_err(|code| reason(code, STAGE, "$.self"))??;
            Ok((g.kind, bits))
        })
    }
    fn scalar(
        &self,
        owner: u64,
        reply: *mut u8,
        body: impl FnOnce(Owner) -> Result<(u32, u64), Failure>,
    ) -> u32 {
        self.counters.entries.fetch_add(1, Relaxed);
        let mut credit = None;
        let result = safe(STAGE, "$", || {
            let token = owner_ticket(owner, STAGE)?;
            credit = Some(owner::direct::<true>(
                &self.ledger,
                &self.counters,
                token,
                STAGE,
            )?);
            let (k, b) = body(token)?;
            if !canonical(k, b) {
                return Err(reason(19, STAGE, "$.result"));
            }
            Ok((k, b))
        });
        // SAFETY: macro preflight establishes the range. Only byte writes, after the body.
        unsafe {
            let set_kind = |k: u32| reply.add(8).cast::<[u8; 4]>().write(k.to_le_bytes());
            match result {
                Ok((k, b)) => {
                    drop(credit);
                    reply.cast::<[u8; 8]>().write(b.to_le_bytes());
                    set_kind(k);
                    0
                }
                Err(mut f) => {
                    if credit.is_none() && f.bytes.is_empty() {
                        return f.code;
                    }
                    if f.bytes.len() > 1 << 20 {
                        f = reason(18, STAGE, "$.error");
                    } else if !(1..=19).contains(&f.code)
                        || f.code == 14
                        || (!f.bytes.is_empty()
                            && !matches!(
                                framework(
                                    &f.bytes,
                                    f.code,
                                    self.artifact
                                        .projection()
                                        .required
                                        .iter()
                                        .any(|r| r == "native-stack")
                                ),
                                Ok(true)
                            ))
                    {
                        f = reason(19, STAGE, "$.error");
                    }
                    let code = f.code;
                    if f.bytes.len() > 4096 {
                        if let Some(c) = credit.as_mut()
                            && let Ok(ticket) = c.publish(f.bytes)
                        {
                            reply
                                .add(16)
                                .cast::<[u8; 8]>()
                                .write(ticket.raw().to_le_bytes());
                            set_kind(2);
                        }
                        return code;
                    }
                    let bytes = if f.bytes.is_empty() {
                        let Some(w) = credit.as_mut().and_then(|c| c.compact.as_mut()) else {
                            return code;
                        };
                        error::compact(w, code, STAGE, "error detail unavailable", "$.error")
                    } else {
                        &f.bytes
                    };
                    if !bytes.is_empty() {
                        std::ptr::copy_nonoverlapping(bytes.as_ptr(), reply.add(24), bytes.len());
                        reply
                            .add(12)
                            .cast::<[u8; 4]>()
                            .write((bytes.len() as u32).to_le_bytes());
                        set_kind(1);
                    }
                    code
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn failure(n: usize) -> Failure {
        let make = |message: &str| {
            error::Detail {
                code: 4,
                category: "framework",
                family: None,
                name: "InvalidHandle",
                message,
                payload: None,
                cause: None,
                stage: STAGE,
                stack: None,
                diagnostic: None,
            }
            .encode()
        };
        make(&"x".repeat(n - make("").bytes.len()))
    }
    #[test]
    fn scalar_storage_and_admission() {
        assert!(!valid_address(usize::MAX - 7));
        assert!(!canonical(26, 0.1f64.to_bits()));
        assert!(!canonical(27, 0xfff8000000000000));
        let artifact = crate::full::contract::ModuleDescriptor {
            module: "sample".into(),
            module_id: "sample".into(),
            ..Default::default()
        }
        .artifact(|_| [0; 32])
        .unwrap();
        let rt = Runtime::new(artifact, &[], Default::default()).unwrap();
        let owner = rt.open_owner(1).ok().unwrap();
        let mut words = [0u64; 515];
        let p = words.as_mut_ptr().cast();
        for (inject, code) in [(1, 5), (2, 18)] {
            owner::FAIL_SCALAR.set(inject);
            let called = std::cell::Cell::new(false);
            assert_eq!(
                rt.scalar(owner, p, |_| {
                    called.set(true);
                    Ok((16, 0))
                }),
                code
            );
            assert!(!called.get());
            assert_eq!(rt.counters.live_credits.load(Relaxed), 0);
            words.fill(0);
        }
        owner::FAIL_SCALAR.set(3);
        assert_eq!(rt.scalar(owner, p, |_| Err(failure(4097))), 4);
        assert_eq!(words, [0; 515]);
        assert_eq!(rt.counters.live_credits.load(Relaxed), 0);
        owner::FAIL_SCALAR.set(0);
        for n in [4096, 4097, 1048576, 1048577] {
            words.fill(0);
            assert_eq!(
                rt.scalar(owner, p, |_| Err(failure(n))),
                if n > 1048576 { 18 } else { 4 }
            );
            if n == 4096 || n > 1048576 {
                assert_eq!(words[1] as u32, 1);
                assert_eq!(words[2], 0);
            } else {
                assert_eq!(words[1], 2);
                let ticket = words[2];
                let mut length = 0;
                // SAFETY: the length slot is valid and the null destination tests consume-on-entry.
                unsafe {
                    assert_eq!(rt.buffer_length(owner, ticket, &mut length), 0);
                    assert_eq!(length, n as u64);
                    assert_eq!(
                        rt.buffer_copy_release(owner, ticket, std::ptr::null_mut(), length),
                        9
                    );
                }
                assert_eq!(rt.buffer_free(owner, ticket), 4);
            }
            assert_eq!(rt.counters.live_credits.load(Relaxed), 0);
        }
        let (mut ack, mut err) = (0, 0);
        assert_eq!(
            // SAFETY: distinct initialized outputs.
            unsafe { rt.owner_control("close", owner, &mut ack, &mut err) },
            0
        );
        assert_eq!(ack, 1);
    }
}
