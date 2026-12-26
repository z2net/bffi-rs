//! Experimental static evidence emitted alongside the original descriptors.
//! No new wire codecs, native symbols or implicit upgrade from ModuleDef.
use super::{AbiPrim, ClassDef, EnumDef, ErrorDef, FunctionDef, RecordDef};

/// Logical Rust width, before narrowing to TS or choosing a wire tag.
#[derive(Clone, Copy)]
pub enum Wire {
    /// Exact primitive representation.
    Scalar(AbiPrim),
    /// String contents.
    Utf8,
    /// Byte slice or owned byte payload.
    Bytes,
    /// No value.
    Unit,
    /// Public reference name from validated Rust syntax.
    Ref(&'static str),
    /// Ordered elements.
    Seq(&'static Wire),
    /// Nullable outer value.
    Option(&'static Wire),
    /// No evidence. Strict emission must fail.
    Unknown,
}

/// Ordered arguments and success value (item for streams).
#[derive(Clone, Copy)]
pub struct Signature {
    /// Excludes implicit receiver and producer context.
    pub params: &'static [Wire],
    /// Unwrapped success type.
    pub result: Wire,
    /// Result wrapper exists. Into conversions do not establish error identity.
    pub fallible: bool,
}

/// Derived declaration paired with field evidence in source order.
#[derive(Clone, Copy)]
pub enum Declaration {
    /// Record fields.
    Record(RecordDef, &'static [Wire]),
    /// One field list per enum variant.
    Enum(EnumDef, &'static [&'static [Wire]]),
    /// One payload per error variant.
    Error(ErrorDef, &'static [&'static [Wire]]),
}

/// Constructor followed by method signatures. Getter widths already live in ClassDef.
pub type Class = (ClassDef, Signature, &'static [Signature]);
/// One callable with its existing ABI and exact types.
pub type Function = (FunctionDef, Signature);

/// Explicit aggregation, independent of the v1 module.
pub struct Contract<'a> {
    /// Stable family identifier.
    pub module_id: &'a str,
    /// Public module name.
    pub module: &'a str,
    /// All reachable declarations must be supplied.
    pub types: &'a [Declaration],
    /// Free functions.
    pub functions: &'a [Function],
    /// Classes.
    pub classes: &'a [Class],
}
