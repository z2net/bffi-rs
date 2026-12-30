//! The generic callback C ABI: wire-encoded arguments and results for
//! the JS-facing exports, plus the declarative generator of the four
//! exports themselves.
//!
//! The layout mirrors `bffi-build`'s `bffi_runtime_abi!` / `bffi-async`'s
//! `bffi_async_abi!`: the generator is a `macro_rules!` defined here and
//! expanded - IN THE USER crate, not in this rlib - so the linker
//! cannot drop the `#[no_mangle]` symbols from the final cdylib.
//!
//! # Generated exports (CALLING-CONVENTION.md, "Callback ABI exports")
//!
//! | Symbol | Signature | Notes |
//! | --- | --- | --- |
//! | `bffi_callback_set_thread` | `() -> ErrorCode` | binds the calling thread as the process-wide JS thread (`WrongThread` when already bound elsewhere) |
//! | `bffi_callback_bind` | `(sig_ret: u8, sig_params_ptr: *const u8, sig_params_len: u64, js_ptr: u64, __ret: *mut u64) -> ErrorCode` | Rust -> JS: stores the opaque JSCallback pointer under a fresh handle |
//! | `bffi_callback_invoke` | `(handle: u64, args_ptr: *const u8, args_len: u64, __ret: *mut u64) -> ErrorCode` | JS -> Rust: invokes the native body; the result travels as a transient-buffer handle holding one wire record |
//! | `bffi_callback_revoke` | `(handle: u64) -> u32` | terminal; `ErrorCode::InvalidHandle` on a second revoke |
//!
//! Signature and argument bytes use the framework-wide wire codec
//! (`bffi::types::wire`): a signature is the return tag byte followed by
//! one parameter tag byte each (`Unit`=0, `I32`=1, `I64`=2, `F64`=3,
//! `Bool`=4, `Str`=5, `Bytes`=6); arguments are concatenated
//! `[tag][payload]` records. Malformed bytes surface as
//! `ErrorCode::InvalidArgument` with a stored message. Note that not
//! every tag the bind accepts can cross the JS-bound C call that
//! `invoke_wait` performs (see `registry::check_js_call_matrix`).
//!
//! # User-crate requirements
//!
//! The expansion names `$crate::bffi_core`, `::bffi_callback` (`$crate`) and
//! `::bffi_build` / `::bffi_types` (the result buffer): the user
//! cdylib crate depends on all four.
//!
//! # Panics
//!
//!
//! The bodies run through the same build policy as every bffi export
//! (DESIGN §6.5): debug builds run bare; release builds wrap in
//! `run_extern_body_or` with the documented sentinel (a `Panic` status
//! for the status-returning exports, `0` for the out-value exports).

// Internal module aliases (the pre-merge crate names).
use crate::bffi_build;
use crate::bffi_core;
use crate::bffi_types;
use bffi_core::{BffiError, ErrorCode, Handle, set_last_error};
use bffi_types::CopiedBuf;
use bffi_types::wire;

use super::error::CallbackError;
use super::registry::{bind_js_callback, invoke, revoke};
use super::thread::{set_js_thread, unset_js_thread};
use super::value::{CallbackSig, Value, ValueType};

/// Stores `error` as the thread-local last error and returns its code:
/// the shared failure epilogue of every export body.
fn store(error: BffiError) -> ErrorCode {
    let code = error.code;
    set_last_error(error);
    code
}

/// Maps a [`CallbackError`] onto the last-error channel and returns
/// its code.
fn store_callback(error: CallbackError) -> ErrorCode {
    store(BffiError::from(error))
}

/// The `out_ok` guard: stores a `NullPointer` last error and returns
/// `false` when `ptr` is null.
fn out_ok<T>(ptr: *mut T) -> bool {
    if ptr.is_null() {
        store(BffiError::new(
            ErrorCode::NullPointer,
            "output pointer is null",
        ));
        return false;
    }
    true
}

/// Builds the `("ptr", "len")` slice the shim received: an empty view
/// for `len == 0` (the null-pointer contract), the raw borrow
/// otherwise.
///
/// Only the `bffi_callback_abi!()` expansion calls this (from the user
/// crate), which the compiler cannot see - hence the permit below.
///
/// # Safety
///
/// `ptr` must point to `len` readable bytes for the duration of the
/// call (the `bun:ffi` TypedArray-pointer contract, CALLING-CONVENTION.md
/// §3); a null `ptr` is only allowed when `len == 0`.
#[doc(hidden)]
pub unsafe fn arg_slice<'a>(ptr: *const u8, len: u64) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        // SAFETY: the caller contract (see above) guarantees `ptr` is
        // non-null and valid for exactly `len` readable bytes.
        unsafe { ::std::slice::from_raw_parts(ptr, len as usize) }
    }
}

/// Validates the representable range of a raw input slice before borrowing.
/// # Errors
/// Returns NullPointer for nonempty null slices or InvalidArgument for oversized lengths.
#[doc(hidden)]
pub fn check_input(ptr: *const u8, len: u64) -> Result<(), ErrorCode> {
    if len != 0 && ptr.is_null() {
        return Err(store(BffiError::new(
            ErrorCode::NullPointer,
            "input pointer is null",
        )));
    }
    if len > isize::MAX as u64 {
        return Err(store(BffiError::new(
            ErrorCode::InvalidArgument,
            "input length exceeds isize::MAX",
        )));
    }
    if len > u64::from(wire::MAX_WIRE_PAYLOAD) {
        return Err(store(limit("bytes", 0)));
    }
    Ok(())
}
fn limit(reason: &str, offset: usize) -> BffiError {
    BffiError::new(
        ErrorCode::InvalidArgument,
        format!("callback {reason} at byte {offset}"),
    )
}

/// Decodes the concatenated `[tag][payload]` argument records into
/// values. An unknown tag or a truncated payload is `InvalidArgument`
/// with the exact byte position.
///
/// # Errors
///
/// [`CallbackError::SignatureMismatch`] is never produced here; only
/// the malformed-shape [`BffiError`] (returned, not stored).
pub fn decode_args(bytes: &[u8]) -> Result<Vec<Value>, BffiError> {
    if bytes.len() > wire::MAX_WIRE_PAYLOAD as usize {
        return Err(limit("bytes", 0));
    }
    let mut remaining = wire::BOUNDED_NODES;
    let mut values = Vec::new();
    let mut offset = 0_usize;
    while offset < bytes.len() {
        if values.len() == wire::BOUNDED_CHILDREN {
            return Err(limit("arguments", offset));
        }
        let tag = bytes[offset];
        if !matches!(tag, wire::TAG_RECORD | wire::TAG_SEQ) {
            remaining = remaining
                .checked_sub(1)
                .ok_or_else(|| limit("nodes", offset))?;
        }
        let malformed = || {
            BffiError::new(
                ErrorCode::InvalidArgument,
                format!(
                    "malformed callback arguments: unknown or truncated value tag {tag} at byte {offset}"
                ),
            )
        };
        let decoded = match tag {
            // Fixed-width records: read the payload, step past it.
            wire::TAG_UNIT => Some((Value::Unit, offset + 1)),
            wire::TAG_I32 => {
                wire::read_i32_le(bytes, offset + 1).map(|v| (Value::I32(v), offset + 1 + 4))
            }
            wire::TAG_I64 => {
                wire::read_i64_le(bytes, offset + 1).map(|v| (Value::I64(v), offset + 1 + 8))
            }
            wire::TAG_F64 => {
                wire::read_f64_le(bytes, offset + 1).map(|v| (Value::F64(v), offset + 1 + 8))
            }
            wire::TAG_BOOL => {
                wire::read_bool(bytes, offset + 1).map(|v| (Value::Bool(v), offset + 1 + 1))
            }
            wire::TAG_U64 => wire::decode_u64(bytes, offset)
                .ok()
                .map(|(v, next)| (Value::U64(v), next)),
            // Var-length records decode through the shared codec
            // readers (which also validate the UTF-8 payload).
            wire::TAG_STR => wire::decode_str(bytes, offset)
                .ok()
                .map(|(text, next)| (Value::Str(text.to_owned()), next)),
            wire::TAG_BYTES => wire::decode_bytes(bytes, offset)
                .ok()
                .map(|(payload, next)| (Value::Bytes(CopiedBuf::from_slice(payload)), next)),
            // Composite records ride as pre-encoded `Wire` payloads:
            // the whole span (header + children) re-emits verbatim.
            wire::TAG_RECORD | wire::TAG_SEQ => {
                let end = record_end(bytes, offset, 0, &mut remaining)?;
                Some((Value::Wire(bytes[offset..end].to_vec()), end))
            }
            _ => None,
        };
        let (value, next) = decoded.ok_or_else(malformed)?;
        values.push(value);
        offset = next;
    }
    Ok(values)
}

/// Validate every child before copying a pre-encoded composite. The
/// remaining node count spans all top-level arguments in this call.
fn record_end(
    bytes: &[u8],
    offset: usize,
    depth: u32,
    remaining: &mut usize,
) -> Result<usize, BffiError> {
    *remaining = remaining
        .checked_sub(1)
        .ok_or_else(|| limit("nodes", offset))?;
    let malformed = || limit("malformed record", offset);
    let tag = *bytes.get(offset).ok_or_else(malformed)?;
    let length = || {
        wire::read_u32_le(bytes, offset + 1)
            .filter(|n| *n <= wire::max_wire_payload())
            .ok_or_else(malformed)
    };
    let end = match tag {
        wire::TAG_UNIT => offset + 1,
        wire::TAG_BOOL => offset + 2,
        wire::TAG_I32 => offset + 5,
        wire::TAG_I64 | wire::TAG_U64 | wire::TAG_F64 => offset + 9,
        wire::TAG_STR | wire::TAG_BYTES | wire::TAG_ERROR => {
            let start = offset + 5;
            let end = start + length()? as usize;
            let data = bytes.get(start..end).ok_or_else(malformed)?;
            if tag != wire::TAG_BYTES {
                std::str::from_utf8(data).map_err(|_| malformed())?;
            }
            end
        }
        wire::TAG_RECORD | wire::TAG_SEQ => {
            if depth >= wire::MAX_WIRE_DEPTH.min(wire::max_wire_depth()) {
                return Err(limit("depth", offset));
            }
            let count = length()? as usize;
            if count > wire::BOUNDED_CHILDREN {
                return Err(limit("children", offset));
            }
            if count > *remaining {
                return Err(limit("nodes", offset));
            }
            let mut next = offset + 5;
            for _ in 0..count {
                next = record_end(bytes, next, depth + 1, remaining)?;
            }
            next
        }
        _ => return Err(malformed()),
    };
    if end > bytes.len() {
        return Err(malformed());
    }
    Ok(end)
}
fn checked_result(value: Value) -> Result<Vec<u8>, BffiError> {
    let max = wire::MAX_WIRE_PAYLOAD as usize;
    let len = match value {
        Value::Str(ref s) => s.len(),
        Value::Bytes(ref b) => b.as_slice().len(),
        Value::Wire(bytes) => {
            if bytes.len() > max {
                return Err(limit("bytes", 0));
            }
            if !matches!(bytes.first(), Some(&wire::TAG_RECORD | &wire::TAG_SEQ)) {
                return Err(limit("expected composite", 0));
            }
            let mut remaining = wire::BOUNDED_NODES;
            let end = record_end(&bytes, 0, 0, &mut remaining)?;
            if end != bytes.len() {
                return Err(limit("trailing data", end));
            }
            return Ok(bytes);
        }
        _ => 0,
    };
    if len > max - 5 {
        return Err(limit("bytes", 0));
    }
    Ok(encode_result(value))
}

/// Encodes the callback result into the wire record stored in the
/// transient-buffer table.
#[must_use]
pub fn encode_result(value: Value) -> Vec<u8> {
    let mut out = Vec::new();
    value.encode_into(&mut out);
    out
}

/// The body behind `bffi_callback_set_thread`.
pub fn set_thread_body() -> ErrorCode {
    match set_js_thread() {
        Ok(()) => ErrorCode::Ok,
        Err(error) => store_callback(error),
    }
}

/// The body behind `bffi_callback_unset_thread`.
pub fn unset_thread_body() -> ErrorCode {
    match unset_js_thread() {
        Ok(()) => ErrorCode::Ok,
        Err(error) => store_callback(error),
    }
}

/// The body behind `bffi_callback_bind`: decodes the signature bytes,
/// stores the opaque JS pointer, writes the fresh handle. The raw-
/// pointer write is guarded by `out_ok` (a null `__ret` reports
/// `NullPointer`, never dereferenced).
/// # Safety
/// A non-null output pointer must be writable and aligned for one u64.
/// The trampoline must satisfy the lifetime and ABI contract of bind_js_callback.
pub unsafe fn bind_body(sig_ret: u8, sig_params: &[u8], js_ptr: u64, __ret: *mut u64) -> ErrorCode {
    if !out_ok(__ret) {
        return ErrorCode::NullPointer;
    }
    let ret = match ValueType::from_wire_tag(sig_ret) {
        Some(ret) => ret,
        None => {
            return store(BffiError::new(
                ErrorCode::InvalidArgument,
                format!("unknown callback return tag {sig_ret}"),
            ));
        }
    };
    if sig_params.len() > wire::BOUNDED_CHILDREN {
        return store(limit("arguments", 0));
    }
    let mut params = Vec::with_capacity(sig_params.len());
    for (index, tag) in sig_params.iter().enumerate() {
        match ValueType::from_wire_tag(*tag) {
            Some(ty) => params.push(ty),
            None => {
                return store(BffiError::new(
                    ErrorCode::InvalidArgument,
                    format!("unknown callback parameter tag {tag} at index {index}"),
                ));
            }
        }
    }
    if js_ptr != 0 && !super::thread::is_js_thread(super::thread::current_thread_id()) {
        return store_callback(CallbackError::WrongThread);
    }
    let Ok(js_ptr) = usize::try_from(js_ptr) else {
        return store(BffiError::new(
            ErrorCode::InvalidArgument,
            "callback pointer does not fit usize",
        ));
    };
    // SAFETY: caller provides a trampoline with the declared ABI and lifetime.
    match unsafe { bind_js_callback(CallbackSig::new(ret, &params), js_ptr) } {
        Ok(handle) => {
            // SAFETY: `__ret` is non-null (checked above) and valid for
            // one `u64` write per the bun:ffi out-parameter contract.
            unsafe { ::std::ptr::write(__ret, handle.as_u64()) };
            ErrorCode::Ok
        }
        Err(error) => store_callback(error),
    }
}

/// The body behind `bffi_callback_invoke`: decodes the arguments,
/// invokes the native body, stores the encoded result in the
/// transient-buffer table and writes its handle.
/// # Safety
/// A non-null output pointer must be writable and aligned for one u64.
pub unsafe fn invoke_body(handle: u64, args: &[u8], __ret: *mut u64) -> ErrorCode {
    if !out_ok(__ret) {
        return ErrorCode::NullPointer;
    }
    let values = match decode_args(args) {
        Ok(values) => values,
        Err(error) => return store(error),
    };
    match invoke(Handle::from_raw(handle), &values) {
        Ok(value) => {
            let bytes = match checked_result(value) {
                Ok(bytes) => bytes,
                Err(e) => return store(e),
            };
            match bffi_build::runtime::store_bytes(CopiedBuf::from_vec(bytes)) {
                Ok(buffer) => {
                    // SAFETY: `__ret` is non-null (checked above) and
                    // valid for one `u64` write per the bun:ffi
                    // out-parameter contract.
                    unsafe { ::std::ptr::write(__ret, buffer.as_u64()) };
                    ErrorCode::Ok
                }
                Err(error) => store(BffiError::from(error)),
            }
        }
        Err(error) => store_callback(error),
    }
}

/// The body behind `bffi_callback_revoke`: `Ok` on a live removal,
/// `InvalidHandle` for an already-revoked/unknown/foreign handle.
#[must_use]
pub fn revoke_body(handle: u64) -> u32 {
    if revoke(Handle::from_raw(handle)) {
        ErrorCode::Ok.as_u32()
    } else {
        store(BffiError::new(
            ErrorCode::InvalidHandle,
            "callback handle is already revoked or unknown",
        ))
        .as_u32()
    }
}

/// Generates the four JS-facing callback exports.
///
/// Call once, at the root of the cdylib crate:
///
/// ```text
/// bffi::callback::bffi_callback_abi!();
/// ```
///
/// # Generated exports
///
/// | Symbol | Signature | Sentinel on panic |
/// |---|---|---|
/// | `bffi_callback_set_thread` | `() -> ErrorCode` | `ErrorCode::Panic` |
/// | `bffi_callback_unset_thread` | `() -> ErrorCode` | `ErrorCode::Panic` |
/// | `bffi_callback_bind` | `(sig_ret: u8, sig_params_ptr: *const u8, sig_params_len: u64, js_ptr: u64, __ret: *mut u64) -> ErrorCode` | `ErrorCode::Panic` (`__ret` untouched) |
/// | `bffi_callback_invoke` | `(handle: u64, args_ptr: *const u8, args_len: u64, __ret: *mut u64) -> ErrorCode` | `ErrorCode::Panic` (`__ret` untouched) |
/// | `bffi_callback_revoke` | `(handle: u64) -> u32` | `ErrorCode::Panic` value |
///
/// The user crate depends on `bffi-core`, `bffi-callback`, `bffi-build`
/// and `bffi-types` (the expansion names all four by absolute path).
#[macro_export]
macro_rules! bffi_callback_abi {
    () => {
        /// C ABI export generated by `bffi::callback::bffi_callback_abi!()`:
        /// binds the calling thread as the process-wide JS thread
        /// (sticky; `ErrorCode::WrongThread` when already bound elsewhere).
        #[unsafe(no_mangle)]
        pub extern "C" fn bffi_callback_set_thread() -> $crate::bffi_core::ErrorCode {
            #[cfg(debug_assertions)]
            {
                $crate::bffi_callback::abi::set_thread_body()
            }
            #[cfg(not(debug_assertions))]
            {
                $crate::bffi_core::boundary::run_extern_body_or(
                    || $crate::bffi_callback::abi::set_thread_body(),
                    $crate::bffi_core::ErrorCode::Panic,
                )
            }
        }

        /// C ABI export generated by `bffi::callback::bffi_callback_abi!()`:
        /// deregisters the calling thread (the explicit shutdown half
        /// of `bffi_callback_set_thread`; idempotent).
        #[unsafe(no_mangle)]
        pub extern "C" fn bffi_callback_unset_thread() -> $crate::bffi_core::ErrorCode {
            #[cfg(debug_assertions)]
            {
                $crate::bffi_callback::abi::unset_thread_body()
            }
            #[cfg(not(debug_assertions))]
            {
                $crate::bffi_core::boundary::run_extern_body_or(
                    || $crate::bffi_callback::abi::unset_thread_body(),
                    $crate::bffi_core::ErrorCode::Panic,
                )
            }
        }

        /// C ABI export generated by `bffi::callback::bffi_callback_abi!()`:
        /// Rust -> JS binding. `sig_ret` is one wire tag byte,
        /// `sig_params` is the parameter tag bytes, `js_ptr` is the
        /// opaque JSCallback pointer token; `__ret` receives the fresh
        /// callback handle.
        /// # Safety
        /// Non-null buffers must satisfy the pointer/length and alignment
        /// contracts; js_ptr must satisfy bind_js_callback's lifetime/ABI contract.
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn bffi_callback_bind(
            sig_ret: u8,
            sig_params_ptr: *const u8,
            sig_params_len: u64,
            js_ptr: u64,
            __ret: *mut u64,
        ) -> $crate::bffi_core::ErrorCode {
            #[cfg(debug_assertions)]
            {
                if let Err(code) =
                    $crate::bffi_callback::abi::check_input(sig_params_ptr, sig_params_len)
                {
                    return code;
                }
                // SAFETY: bun:ffi keeps the TypedArray pointer valid for
                // the duration of the call; `len == 0` takes the empty
                // slice branch (CALLING-CONVENTION.md §3).
                let params = unsafe {
                    $crate::bffi_callback::abi::arg_slice(sig_params_ptr, sig_params_len)
                };
                // SAFETY: caller provides valid output and callback contracts.
                unsafe { $crate::bffi_callback::abi::bind_body(sig_ret, params, js_ptr, __ret) }
            }
            #[cfg(not(debug_assertions))]
            {
                $crate::bffi_core::boundary::run_extern_body_or(
                    || {
                        if let Err(code) =
                            $crate::bffi_callback::abi::check_input(sig_params_ptr, sig_params_len)
                        {
                            return code;
                        }
                        // SAFETY: see the debug branch.
                        let params = unsafe {
                            $crate::bffi_callback::abi::arg_slice(sig_params_ptr, sig_params_len)
                        };
                        // SAFETY: caller provides valid output and callback contracts.
                        unsafe {
                            $crate::bffi_callback::abi::bind_body(sig_ret, params, js_ptr, __ret)
                        }
                    },
                    $crate::bffi_core::ErrorCode::Panic,
                )
            }
        }

        /// C ABI export generated by `bffi::callback::bffi_callback_abi!()`:
        /// JS -> Rust invocation. `args` are the concatenated wire
        /// records; on success `__ret` receives the transient-buffer
        /// handle of the encoded result.
        /// # Safety
        /// Non-null buffers must satisfy their pointer/length and alignment contracts.
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn bffi_callback_invoke(
            handle: u64,
            args_ptr: *const u8,
            args_len: u64,
            __ret: *mut u64,
        ) -> $crate::bffi_core::ErrorCode {
            #[cfg(debug_assertions)]
            {
                if let Err(code) = $crate::bffi_callback::abi::check_input(args_ptr, args_len) {
                    return code;
                }
                // SAFETY: bun:ffi keeps the TypedArray pointer valid for
                // the duration of the call; `len == 0` takes the empty
                // slice branch (CALLING-CONVENTION.md §3).
                let args = unsafe { $crate::bffi_callback::abi::arg_slice(args_ptr, args_len) };
                // SAFETY: caller provides valid output and callback contracts.
                unsafe { $crate::bffi_callback::abi::invoke_body(handle, args, __ret) }
            }
            #[cfg(not(debug_assertions))]
            {
                $crate::bffi_core::boundary::run_extern_body_or(
                    || {
                        if let Err(code) =
                            $crate::bffi_callback::abi::check_input(args_ptr, args_len)
                        {
                            return code;
                        }
                        // SAFETY: see the debug branch.
                        let args =
                            unsafe { $crate::bffi_callback::abi::arg_slice(args_ptr, args_len) };
                        // SAFETY: caller provides a valid output slot.
                        unsafe { $crate::bffi_callback::abi::invoke_body(handle, args, __ret) }
                    },
                    $crate::bffi_core::ErrorCode::Panic,
                )
            }
        }

        /// C ABI export generated by `bffi::callback::bffi_callback_abi!()`:
        /// terminal revocation in both directions. Returns the
        /// [`ErrorCode`]($crate::bffi::core::ErrorCode) value (`0` = Ok, `4` =
        /// InvalidHandle for a second revoke).
        #[unsafe(no_mangle)]
        pub extern "C" fn bffi_callback_revoke(handle: u64) -> u32 {
            #[cfg(debug_assertions)]
            {
                $crate::bffi_callback::abi::revoke_body(handle)
            }
            #[cfg(not(debug_assertions))]
            {
                $crate::bffi_core::boundary::run_extern_body_or(
                    || $crate::bffi_callback::abi::revoke_body(handle),
                    $crate::bffi_core::ErrorCode::Panic.as_u32(),
                )
            }
        }
    };
}
