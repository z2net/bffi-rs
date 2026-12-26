//! Full-1 callback registrations share the owner's admission and delivery lane.
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char};
use std::num::NonZeroU64;
use std::rc::Rc;

use super::contract::{IndexedCallback, SlotType, Trampoline, WIRE_BYTES};
use super::error::{self, Failure};
use super::hooks::{Callback, CallbackInputs, CallbackLease, Owner};
use super::owner::{self, Participant, Participation};
use super::shape::{Shape, word};
use super::sync::{Runtime, input, reason, safe};
use super::value::{Checked, Invalid, Reader, Wire, Writer};

mod native;
pub use native::{ArgumentsCons, Structural, native_declaration};

const STAGE: &str = "callback.invoke";
type Input<'a> = &'a [u8];
type ResultFrame<'a> = &'a mut Writer;
type ResultBody = Result<(), Failure>;

pub enum Native {
    Once(Box<dyn FnOnce(Input<'_>, ResultFrame<'_>) -> ResultBody>),
    Mut(Box<dyn FnMut(Input<'_>, ResultFrame<'_>) -> ResultBody>),
    Fn(Box<dyn Fn(Input<'_>, ResultFrame<'_>) -> ResultBody>),
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Kind {
    Once,
    Mut,
    Fn,
}

impl Native {
    fn kind(&self) -> Kind {
        match self {
            Self::Once(_) => Kind::Once,
            Self::Mut(_) => Kind::Mut,
            Self::Fn(_) => Kind::Fn,
        }
    }
}

enum Body {
    Native(Native),
    Js(usize),
}
struct Registration {
    index: usize,
    kind: Kind,
    body: RefCell<Option<Body>>,
    revoked: Cell<bool>,
    active: Cell<bool>,
    _credit: Participation,
}
type Key = (u64, u64);
thread_local! {
    static ENTRIES: RefCell<HashMap<Key, Rc<Registration>>> = RefCell::default();
    static ACTIVE: RefCell<Vec<(Key, bool, Option<String>)>> = RefCell::default();
}

fn failure(status: u32) -> Failure {
    reason(status, STAGE, "$.callback")
}

fn key(owner: Owner, raw: u64) -> Key {
    (owner.raw(), raw)
}

fn get(owner: Owner, raw: u64) -> Result<Rc<Registration>, u32> {
    ENTRIES
        .with(|entries| entries.borrow().get(&key(owner, raw)).cloned())
        .filter(|entry| !entry.revoked.get())
        .ok_or(4)
}

fn ready(owner: Owner, raw: u64) -> Result<Rc<Registration>, u32> {
    let entry = get(owner, raw)?;
    if entry.kind == Kind::Mut && entry.active.get() {
        return Err(16);
    }
    Ok(entry)
}

fn revoke(owner: Owner, raw: u64) -> Result<(), u32> {
    let entry = ENTRIES
        .with(|entries| entries.borrow_mut().remove(&key(owner, raw)))
        .ok_or(4u32)?;
    entry.revoked.set(true);
    Ok(())
}

struct Lease(Callback, Rc<Registration>);
impl CallbackLease for Lease {
    fn ticket(&self) -> Callback {
        let _registration = &self.1;
        self.0
    }
}

impl CallbackInputs for Runtime {
    fn lease(
        &self,
        owner: Owner,
        target: &str,
        raw: NonZeroU64,
    ) -> Result<Box<dyn CallbackLease + '_>, u32> {
        if self.is_closing(owner)? {
            return Err(4);
        }
        let entry = get(owner, raw.get())?;
        let row = &self.artifact().projection().callbacks[entry.index];
        if word(&row.callback, "id") != target || row.trampoline.is_none() {
            return Err(4);
        }
        if entry.kind == Kind::Mut && entry.active.get() {
            return Err(16);
        }
        Ok(Box::new(Lease(Callback::bound(owner, raw), entry)))
    }
}

fn kind(name: &str) -> Kind {
    match name {
        "once" => Kind::Once,
        "mut" => Kind::Mut,
        _ => Kind::Fn,
    }
}

struct Active(Key);
impl Active {
    fn enter(key: Key, js: bool) -> Self {
        ACTIVE.with(|active| active.borrow_mut().push((key, js, None)));
        Self(key)
    }
    fn take_error(&self) -> Option<String> {
        ACTIVE.with(|active| {
            let mut active = active.borrow_mut();
            let (key, _, message) = active.last_mut()?;
            if *key == self.0 { message.take() } else { None }
        })
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        ACTIVE.with(|active| {
            active.borrow_mut().pop();
        });
    }
}

impl Runtime {
    fn register_callback(&self, owner: Owner, index: usize, body: Body) -> Result<u64, u32> {
        let row = self
            .artifact()
            .projection()
            .callbacks
            .get(index)
            .ok_or(11u32)?;
        let kind = kind(word(&row.callback, "callKind"));
        match &body {
            Body::Native(native) if row.trampoline.is_none() && native.kind() == kind => {}
            Body::Js(_) if row.trampoline.is_some() => {}
            _ => return Err(11),
        }
        let credit = self.participate(owner, Participant::Callback)?;
        let raw = ((index as u64 + 1) << 48) | owner::image_generation()?;
        let entry = Rc::new(Registration {
            index,
            kind,
            body: RefCell::new(Some(body)),
            revoked: Cell::new(false),
            active: Cell::new(false),
            _credit: credit,
        });
        ENTRIES.with(|entries| entries.borrow_mut().insert(key(owner, raw), entry));
        Ok(raw)
    }

    fn native_row(&self, id: &str) -> Option<&IndexedCallback> {
        self.artifact()
            .projection()
            .callbacks
            .iter()
            .find(|row| row.trampoline.is_none() && word(&row.callback, "id") == id)
    }

    /// Register a structural frame adapter for an explicitly declared native signature.
    pub fn register_native_callback(
        &self,
        owner: Owner,
        id: &str,
        body: Native,
    ) -> Result<Callback, u32> {
        let row = self.native_row(id).ok_or(11u32)?;
        self.register_native_row(owner, row.index as usize, body)
    }

    fn register_native_row(
        &self,
        owner: Owner,
        index: usize,
        body: Native,
    ) -> Result<Callback, u32> {
        let raw = self.register_callback(owner, index, Body::Native(body))?;
        NonZeroU64::new(raw)
            .map(|raw| Callback::bound(owner, raw))
            .ok_or(19)
    }

    fn run_callback(
        &self,
        owner: Owner,
        raw: u64,
        entry: Rc<Registration>,
        frame: &[u8],
        output: &mut Writer,
        deadline: Option<std::time::Instant>,
    ) -> Result<(), Failure> {
        let _active_credit = self
            .participate(owner, Participant::ActiveCallback)
            .map_err(failure)?;
        let row = &self.artifact().projection().callbacks[entry.index];
        let shape = Shape::new(self.artifact());
        shape
            .callback_args(&row.callback, frame, row.trampoline.is_some())
            .map_err(|invalid| error::invalid(&invalid, STAGE, None))?;
        let args = row
            .trampoline
            .as_ref()
            .map(|signature| JsArgs::read(signature, frame))
            .transpose()
            .map_err(|invalid| error::invalid(&invalid, STAGE, None))?;
        if deadline.is_some_and(|deadline| std::time::Instant::now() >= deadline) {
            return Err(failure(15));
        }
        if entry.kind == Kind::Mut && entry.active.replace(true) {
            return Err(failure(16));
        }
        let active = Active::enter(key(owner, raw), row.trampoline.is_some());
        let dispatch = |body: &Body, output: &mut Writer| match body {
            Body::Js(pointer) => {
                let (Some(signature), Some(args)) = (&row.trampoline, &args) else {
                    return Err(failure(19));
                };
                // SAFETY: register_callback accepts a Bun trampoline only through
                // callback_bind's ABI, thread-affinity and lifetime contract.
                unsafe { args.invoke(*pointer, signature.result.ty, &active, output) }
            }
            Body::Native(Native::Fn(body)) => body(frame, output),
            _ => Err(failure(19)),
        };
        match entry.kind {
            Kind::Once => {
                revoke(owner, raw).map_err(failure)?;
                let body = entry.body.borrow_mut().take().ok_or_else(|| failure(4))?;
                match body {
                    Body::Native(Native::Once(body)) => body(frame, output),
                    body => dispatch(&body, output),
                }?;
            }
            Kind::Mut => {
                let mut body = entry.body.borrow_mut().take().ok_or_else(|| failure(19))?;
                let mut returned = false;
                let result = safe(STAGE, "$.callback", || {
                    let result = match &mut body {
                        Body::Native(Native::Mut(body)) => body(frame, output),
                        body => dispatch(body, output),
                    };
                    returned = true;
                    result
                });
                entry.active.set(false);
                if !returned {
                    let _ = revoke(owner, raw);
                } else if !entry.revoked.get() {
                    *entry.body.borrow_mut() = Some(body);
                }
                result?;
            }
            Kind::Fn => {
                let body = entry.body.borrow();
                dispatch(body.as_ref().ok_or_else(|| failure(4))?, output)?;
            }
        }
        shape
            .callback_result(&row.callback, output.bytes(), row.trampoline.is_some())
            .map_err(|invalid| error::encoding(&invalid, STAGE, None))
    }

    /// Invoke a live owner registration on the current thread and return owned Wire 3.
    pub fn invoke_callback(
        &self,
        owner: Owner,
        ticket: Callback,
        frame: &[u8],
    ) -> Result<Vec<u8>, Failure> {
        if ticket.owner().is_some_and(|bound| bound != owner)
            || self.is_closing(owner).map_err(failure)?
        {
            return Err(failure(4));
        }
        let entry = ready(owner, ticket.raw()).map_err(failure)?;
        let _credit = self.reserve_transient(owner.raw(), false, STAGE)?;
        let mut output = self.result_writer(WIRE_BYTES, STAGE, "$.result")?;
        safe(STAGE, "$.callback", || {
            self.run_callback(owner, ticket.raw(), entry, frame, &mut output, None)
        })?;
        Ok(output.finish())
    }

    /// Move owned arguments to a targeted owner lane, with a finite deadline.
    #[cfg(feature = "event-loop")]
    pub fn invoke_callback_wait(
        &'static self,
        owner: Owner,
        ticket: Callback,
        signature: &str,
        frame: Vec<u8>,
        timeout: std::time::Duration,
    ) -> Result<Vec<u8>, Failure> {
        if ACTIVE.with(|active| !active.borrow().is_empty()) {
            return Err(failure(16));
        }
        if ticket.owner().is_some_and(|bound| bound != owner) {
            return Err(failure(4));
        }
        let deadline = std::time::Instant::now()
            .checked_add(timeout)
            .ok_or_else(|| failure(8))?;
        let row = self
            .artifact()
            .projection()
            .callbacks
            .iter()
            .find(|row| word(&row.callback, "id") == signature)
            .ok_or_else(|| failure(11))?;
        Shape::new(self.artifact())
            .callback_args(&row.callback, &frame, row.trampoline.is_some())
            .map_err(|invalid| error::invalid(&invalid, STAGE, None))?;
        let index = row.index as usize;
        let result = self.wait_on_owner(
            owner,
            deadline.saturating_duration_since(std::time::Instant::now()),
            move || {
                let entry = get(owner, ticket.raw())?;
                if entry.index != index {
                    return Err(4);
                }
                if entry.kind == Kind::Mut && entry.active.get() {
                    return Err(16);
                }
                Ok((|| {
                    let _credit = self.reserve_transient(owner.raw(), false, STAGE)?;
                    let mut output = self.result_writer(WIRE_BYTES, STAGE, "$.result")?;
                    self.run_callback(
                        owner,
                        ticket.raw(),
                        entry,
                        &frame,
                        &mut output,
                        Some(deadline),
                    )?;
                    Ok(output.finish())
                })())
            },
        );
        result.map_err(failure)?
    }

    pub(super) fn close_callbacks(&self, owner: Owner) {
        let entries = ENTRIES.with(|entries| {
            entries
                .borrow_mut()
                .extract_if(|(candidate, _), _| *candidate == owner.raw())
                .map(|(_, entry)| entry)
                .collect::<Vec<_>>()
        });
        for entry in &entries {
            entry.revoked.set(true);
        }
        drop(entries);
    }

    /// # Safety
    /// All frame and slot arguments follow the full-1 ABI. A bound trampoline
    /// has the exact sealed signature and owner lifetime.
    // Generated full-1 controls pass the operation and ABI slots positionally.
    #[allow(clippy::too_many_arguments)]
    pub unsafe fn callback_control(
        &self,
        op: &str,
        raw_owner: u64,
        ticket: u64,
        pointer: *const u8,
        length: u64,
        out: *mut u64,
        err: *mut u64,
    ) -> u32 {
        let mut ignored = 0u64;
        let out = if op == "callback_revoke" {
            &mut ignored as *mut u64
        } else {
            out
        };
        // SAFETY: the caller supplies disjoint writable slots (revoke uses
        // a local output), an immutable invoke frame and, for bind, a live
        // owner-thread trampoline matching the sealed callback signature.
        unsafe {
            self.boundary(raw_owner, out, err, STAGE, |credit| {
                let owner =
                    Owner::from_parts(NonZeroU64::new(raw_owner).ok_or_else(|| failure(3))?);
                let closing = self.is_closing(owner).map_err(failure)?;
                if op == "callback_revoke" {
                    return revoke(owner, ticket).map(|()| 0).map_err(failure);
                }
                if closing {
                    return Err(failure(4));
                }
                if op == "callback_bind" {
                    *credit = Some(self.reserve_transient(raw_owner, false, STAGE)?);
                    let pointer = usize::try_from(length)
                        .ok()
                        .filter(|ptr| *ptr != 0)
                        .ok_or_else(|| failure(9))?;
                    return self
                        .register_callback(owner, ticket as usize, Body::Js(pointer))
                        .map_err(failure);
                }
                if op != "callback_invoke" {
                    return Err(failure(11));
                }
                let entry = ready(owner, ticket).map_err(failure)?;
                let credit = credit.insert(self.reserve_transient(raw_owner, false, STAGE)?);
                let frame = input(pointer, length, WIRE_BYTES, STAGE)?;
                let mut output = self.result_writer(WIRE_BYTES, STAGE, "$.result")?;
                self.run_callback(owner, ticket, entry, frame, &mut output, None)?;
                Ok(credit.publish(output.finish()).map_err(failure)?.raw())
            })
        }
    }

    /// # Safety
    /// The message is readable and immutable for the call.
    pub unsafe fn callback_fail(&self, owner: u64, ticket: u64, data: *const u8, len: u64) -> u32 {
        let Some(owner) = NonZeroU64::new(owner).map(Owner::from_parts) else {
            return 3;
        };
        if let Err(status) = self.is_closing(owner) {
            return status;
        }
        // SAFETY: the caller keeps the message readable and immutable for
        // this call. input checks the length and rejects nonempty null data.
        let message = match unsafe { input(data, len, 4096, STAGE) } {
            Ok(bytes) => match std::str::from_utf8(bytes) {
                Ok(text) => text,
                Err(_) => return 7,
            },
            Err(error) => return error.code,
        };
        ACTIVE.with(|active| {
            let mut active = active.borrow_mut();
            let Some((current, js, slot)) = active.last_mut() else {
                return 4;
            };
            if !*js || *current != key(owner, ticket) || slot.is_some() {
                return 4;
            }
            *slot = Some(message.to_owned());
            0
        })
    }
}

enum JsArg {
    I32(i32),
    I64(i64),
    U64(u64),
    F64(f64),
    Bool(u8),
    String(CString),
}

impl JsArg {
    fn read(ty: SlotType, reader: &mut Reader<'_>) -> Checked<Self> {
        let path = "$.args";
        Ok(match ty {
            SlotType::I32 => Self::I32(i32::read(reader, path)?),
            SlotType::I64 => Self::I64(i64::read(reader, path)?),
            SlotType::U64 => Self::U64(u64::read(reader, path)?),
            SlotType::F64 => Self::F64(f64::read(reader, path)?),
            SlotType::U8 => Self::Bool(u8::from(bool::read(reader, path)?)),
            SlotType::CStr => Self::String(
                CString::new(reader.text(true, path)?)
                    .map_err(|_| Invalid::shape(path, "callback cstring"))?,
            ),
            _ => return Err(Invalid::shape(path, "callback parameter")),
        })
    }
}

struct JsArgs {
    first: Option<JsArg>,
    second: Option<JsArg>,
}

// Expand only the sealed six scalar/cstring ABI choices for each position.
macro_rules! with_arg {
    ($arg:expr, $value:ident, $body:expr) => {
        match *$arg {
            JsArg::I32($value) => $body,
            JsArg::I64($value) => $body,
            JsArg::U64($value) => $body,
            JsArg::F64($value) => $body,
            JsArg::Bool($value) => $body,
            JsArg::String(ref text) => {
                let $value = text.as_ptr();
                $body
            }
        }
    };
}

impl JsArgs {
    fn read(signature: &Trampoline, frame: &[u8]) -> Checked<Self> {
        let mut reader = super::sync::arguments(frame, signature.args.len())?;
        let first = signature
            .args
            .first()
            .map(|slot| JsArg::read(slot.ty, &mut reader))
            .transpose()?;
        let second = signature
            .args
            .get(1)
            .map(|slot| JsArg::read(slot.ty, &mut reader))
            .transpose()?;
        reader.leave();
        reader.finish("$.args")?;
        Ok(Self { first, second })
    }

    unsafe fn invoke(
        &self,
        f: usize,
        result: SlotType,
        active: &Active,
        w: &mut Writer,
    ) -> ResultBody {
        use std::mem::transmute;

        macro_rules! call {
            ($result:ty) => {
                match (&self.first, &self.second) {
                    (None, None) => {
                        // SAFETY: the live owner-thread trampoline takes no arguments
                        // and the sealed result slot selects $result.
                        unsafe { transmute::<usize, unsafe extern "C" fn() -> $result>(f)() }
                    }
                    (Some(a), None) => with_arg!(a, a, {
                        // SAFETY: with_arg selects the bound trampoline's sole ABI
                        // argument and self keeps any CString live through the call.
                        // The result type comes from the same sealed signature.
                        unsafe { transmute::<usize, unsafe extern "C" fn(_) -> $result>(f)(a) }
                    }),
                    (Some(a), Some(b)) => with_arg!(
                        a,
                        a,
                        with_arg!(b, b, {
                            // SAFETY: both arguments and $result match the live
                            // trampoline's sealed slots in order. self owns any
                            // CString storage until the call returns.
                            unsafe {
                                transmute::<usize, unsafe extern "C" fn(_, _) -> $result>(f)(a, b)
                            }
                        })
                    ),
                    (None, Some(_)) => return Err(failure(19)),
                }
            };
        }
        let path = "$.result";
        let check = || {
            active.take_error().map_or(Ok(()), |message| {
                Err(error::framework(11, STAGE, &message, "$.callback", 0))
            })
        };
        macro_rules! write {
            ($ty:ty) => {{
                let result = call!($ty);
                check()?;
                result.write(w, path)
            }};
        }
        let checked = match result {
            SlotType::I32 => write!(i32),
            SlotType::I64 => write!(i64),
            SlotType::U64 => write!(u64),
            SlotType::F64 => write!(f64),
            SlotType::U8 => {
                let value = call!(u8);
                check()?;
                match value {
                    0 | 1 => (value == 1).write(w, path),
                    _ => return Err(failure(11)),
                }
            }
            SlotType::CStr => {
                let value = call!(*const c_char);
                check()?;
                if value.is_null() {
                    return Err(failure(11));
                }
                // SAFETY: the trampoline contract supplies a terminated string
                // that stays live through this copy.
                let value = unsafe { CStr::from_ptr(value) }
                    .to_str()
                    .map_err(|_| failure(7))?;
                w.text(value, path)
            }
            _ => return Err(failure(11)),
        };
        checked.map_err(|invalid| error::encoding(&invalid, STAGE, None))
    }
}

#[doc(hidden)]
pub fn declared_direction(row: &super::contract::Descriptor, js: bool) -> Result<(), &'static str> {
    use super::contract::Descriptor;
    let Descriptor::Object(fields) = row else {
        return Err("invalid callback declaration");
    };
    match fields.get("direction") {
        Some(Descriptor::Text(direction)) if direction == if js { "js" } else { "native" } => {
            Ok(())
        }
        _ => Err("bffi_module callback direction does not match declaration"),
    }
}

#[derive(Clone, Copy)]
pub enum Direction {
    Js,
    Native,
}

#[derive(Clone, Copy)]
pub enum CallKind {
    Once,
    Mut,
    Fn,
}

#[derive(Clone, Copy)]
pub enum Type {
    I32,
    I64,
    U64,
    F64,
    Bool,
    String,
    Bytes,
    Wire,
    Unit,
}

impl Type {
    fn descriptor(self) -> super::contract::Descriptor {
        use super::schema;
        match self {
            Self::String => schema::kind("utf8"),
            Self::Bytes => schema::kind("bytes"),
            Self::Wire => schema::kind("wire"),
            Self::Unit => schema::kind("unit"),
            scalar => schema::repr(
                "scalar",
                match scalar {
                    Self::I32 => "i32",
                    Self::I64 => "i64",
                    Self::U64 => "u64",
                    Self::F64 => "f64",
                    Self::Bool => "bool",
                    _ => unreachable!("scalar callback type"),
                },
            ),
        }
    }
}

/// Declare the exact callback signature and registration mode for aggregation.
pub fn declaration(
    id: &str,
    name: &str,
    direction: Direction,
    kind: CallKind,
    params: &[Type],
    result: Type,
) -> super::contract::Descriptor {
    use super::schema;
    let params = params
        .iter()
        .enumerate()
        .map(|(index, ty)| schema::param(&format!("arg{index}"), ty.descriptor(), "value"))
        .collect();
    schema::object([
        ("id", schema::text(id)),
        ("name", schema::text(name)),
        (
            "direction",
            schema::text(match direction {
                Direction::Js => "js",
                Direction::Native => "native",
            }),
        ),
        (
            "callKind",
            schema::text(match kind {
                CallKind::Once => "once",
                CallKind::Mut => "mut",
                CallKind::Fn => "fn",
            }),
        ),
        ("params", schema::array(params)),
        ("result", result.descriptor()),
    ])
}
