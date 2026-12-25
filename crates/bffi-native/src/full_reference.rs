//! Full-1 descriptor and dispatch for the reference cdylib. The legacy
//! exports and these bindings share the same application bodies.

use bffi::full::{
    callbacks::{self, CallKind, Direction, Type},
    contract::{Descriptor, WIRE_BYTES},
    hooks::Callback,
    value::{self, Invalid, Writer},
};
use bffi::{BffiError, ErrorCode, bffi_export, bffi_module};
use sha2::{Digest, Sha256};

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[bffi_export]
fn add(a: u32, b: u32) -> u32 {
    super::add(a, b)
}

#[bffi_export]
fn shout(name: &str) -> String {
    super::shout(name)
}

#[bffi_export]
fn version() -> String {
    super::version()
}

fn handler() -> Descriptor {
    callbacks::declaration(
        "handler",
        "handler",
        Direction::Js,
        CallKind::Fn,
        &[Type::String],
        Type::String,
    )
}

fn wire_error(error: Invalid) -> BffiError {
    let code = ErrorCode::from_u32(error.code).unwrap_or(ErrorCode::InvalidArgument);
    BffiError::new(code, format!("{} at {}", error.reason, error.path))
}

/// Invoke the owner-bound JS handler with "ping" and return its reply.
#[bffi_export]
fn roundtrip(#[bffi_callback("handler")] handler: Callback) -> Result<String, BffiError> {
    let owner = handler
        .owner()
        .ok_or_else(|| BffiError::new(ErrorCode::InvalidArgument, "expected a leased callback"))?;
    let runtime =
        module_def::runtime().map_err(|message| BffiError::new(ErrorCode::DomainError, message))?;
    let mut frame = Writer::new(WIRE_BYTES);
    frame.record(1, "$.args").map_err(wire_error)?;
    frame.text("ping", "$.args[0]").map_err(wire_error)?;
    frame.leave();

    let reply = runtime
        .invoke_callback(owner, handler, &frame.finish())
        .map_err(|failure| {
            let code = ErrorCode::from_u32(failure.code).unwrap_or(ErrorCode::DomainError);
            BffiError::new(code, format!("handler failed with status {}", failure.code))
        })?;
    value::decode(&reply, WIRE_BYTES, "$.result").map_err(wire_error)
}

bffi_module!(
    module = "native", id = "native", sha256 = digest,
    functions = [add, roundtrip, shout, version],
    callbacks = [js handler]
);
