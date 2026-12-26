//! Rust type evidence and adapters for structural native callbacks.
use super::{CallKind, Direction, Native, Runtime, STAGE, Type, declaration};
use crate::{
    BffiError,
    full::{
        allocations::{self, Kind},
        contract::{Descriptor, WIRE_BYTES},
        error::{self, Failure},
        hooks::{Callback, Owner},
        shape::{list, member},
        sync::arguments,
        value::{self, Checked, Reader, Wire, Writer},
    },
};

mod sealed {
    pub trait Argument {}
    pub trait Output {}
    pub trait Arguments {}
}

/// One validated structural Wire value. Use the existing Wire codec to
/// construct or decode records, sequences and their constituent values.
#[derive(Debug)]
pub struct Structural(Vec<u8>);

impl Structural {
    pub fn encode<T: Wire>(value: &T) -> Checked<Self> {
        let frame = value::encode(value, WIRE_BYTES, "$.value")?;
        let mut reader = Reader::new(&frame, WIRE_BYTES, "$.value")?;
        value::structural(&mut reader, "$.value", false)?;
        reader.finish("$.value")?;
        Ok(Self(frame))
    }

    pub fn decode<T: Wire>(&self) -> Checked<T> {
        value::decode(&self.0, WIRE_BYTES, "$.value")
    }
}

impl Wire for Structural {
    fn read(reader: &mut Reader<'_>, path: &str) -> Checked<Self> {
        let before = reader.remaining();
        value::structural(reader, path, false)?;
        let bytes = before[..before.len() - reader.remaining().len()].to_vec();
        allocations::growth(Kind::DecodedValue, 0, bytes.capacity());
        Ok(Self(bytes))
    }

    fn write(&self, writer: &mut Writer, path: &str) -> Checked<()> {
        writer.put(&self.0, path)
    }
}

#[doc(hidden)]
pub trait Argument: Wire + sealed::Argument {
    const TYPE: Type;
}

#[doc(hidden)]
pub trait Output: sealed::Output {
    const TYPE: Type;
    fn encode(self, writer: &mut Writer, stack: bool) -> Result<(), Failure>;
}

fn encode<T: Wire>(value: T, writer: &mut Writer) -> Result<(), Failure> {
    value
        .write(writer, "$.result")
        .map_err(|invalid| error::encoding(&invalid, STAGE, None))
}

macro_rules! callback_values {
    ($($rust:ty => $kind:ident),+ $(,)?) => {$(
        impl sealed::Argument for $rust {}
        impl Argument for $rust { const TYPE: Type = Type::$kind; }

        impl sealed::Output for $rust {}
        impl Output for $rust {
            const TYPE: Type = Type::$kind;
            fn encode(self, writer: &mut Writer, _: bool) -> Result<(), Failure> {
                encode(self, writer)
            }
        }
    )+};
}
callback_values!(
    i32 => I32, i64 => I64, u64 => U64, f64 => F64, bool => Bool,
    String => String, Vec<u8> => Bytes, Structural => Wire,
);

impl sealed::Output for () {}
impl Output for () {
    const TYPE: Type = Type::Unit;
    fn encode(self, writer: &mut Writer, _: bool) -> Result<(), Failure> {
        encode(self, writer)
    }
}

impl<T: Output, E: Into<BffiError>> sealed::Output for Result<T, E> {}
impl<T: Output, E: Into<BffiError>> Output for Result<T, E> {
    const TYPE: Type = T::TYPE;
    fn encode(self, writer: &mut Writer, stack: bool) -> Result<(), Failure> {
        match self {
            Ok(result) => result.encode(writer, stack),
            Err(error) => Err(error::converted(&error.into(), STAGE, None, stack)),
        }
    }
}

#[doc(hidden)]
pub trait Arguments: sealed::Arguments {
    fn types(types: &mut Vec<Type>);
    fn read(reader: &mut Reader<'_>, index: &mut usize) -> Checked<Self>
    where
        Self: Sized;
}

/// A typed parameter list for signatures larger than the flat tuple forms.
/// Its elements become individual argument fields, in head-to-tail order.
pub struct ArgumentsCons<T, Rest>(pub T, pub Rest);

fn read_argument<T: Argument>(reader: &mut Reader<'_>, index: &mut usize) -> Checked<T> {
    let path = value::at("$.args", *index);
    *index += 1;
    T::read(reader, &path)
}

impl<T: Argument, Rest: Arguments> sealed::Arguments for ArgumentsCons<T, Rest> {}
impl<T: Argument, Rest: Arguments> Arguments for ArgumentsCons<T, Rest> {
    fn types(types: &mut Vec<Type>) {
        types.push(T::TYPE);
        Rest::types(types);
    }
    fn read(reader: &mut Reader<'_>, index: &mut usize) -> Checked<Self> {
        Ok(Self(
            read_argument(reader, index)?,
            Rest::read(reader, index)?,
        ))
    }
}

#[doc(hidden)]
pub trait CallOnce<A, R> {
    fn call_once(self, args: A) -> R;
}
#[doc(hidden)]
pub trait CallMut<A, R> {
    fn call_mut(&mut self, args: A) -> R;
}
#[doc(hidden)]
pub trait CallFn<A, R> {
    fn call(&self, args: A) -> R;
}

macro_rules! callable {
    ([$($ty:ident),*], $args:ty, $pattern:pat, [$($argument:ident: $arg_ty:ty),*]) => {
        impl<F, R, $($ty),*> CallOnce<$args, R> for F where F: FnOnce($($arg_ty),*) -> R {
            fn call_once(self, $pattern: $args) -> R { self($($argument),*) }
        }
        impl<F, R, $($ty),*> CallMut<$args, R> for F where F: FnMut($($arg_ty),*) -> R {
            fn call_mut(&mut self, $pattern: $args) -> R { self($($argument),*) }
        }
        impl<F, R, $($ty),*> CallFn<$args, R> for F where F: Fn($($arg_ty),*) -> R {
            fn call(&self, $pattern: $args) -> R { self($($argument),*) }
        }
    };
}

callable!([T, Rest], ArgumentsCons<T, Rest>, args, [args: ArgumentsCons<T, Rest>]);

impl sealed::Arguments for () {}
impl Arguments for () {
    fn types(_: &mut Vec<Type>) {}
    fn read(_: &mut Reader<'_>, _: &mut usize) -> Checked<Self> {
        Ok(())
    }
}
callable!([], (), (), []);

macro_rules! flat_args {
    ($($ty:ident : $argument:ident),+) => {
        impl<$($ty: Argument),+> sealed::Arguments for ($($ty,)+) {}
        impl<$($ty: Argument),+> Arguments for ($($ty,)+) {
            fn types(types: &mut Vec<Type>) { types.extend([$($ty::TYPE),+]); }
            fn read(reader: &mut Reader<'_>, index: &mut usize) -> Checked<Self> {
                Ok(($(read_argument::<$ty>(reader, index)?,)+))
            }
        }
        callable!([$($ty),+], ($($ty,)+), ($($argument,)+), [$($argument: $ty),+]);
    };
}
flat_args!(A: a);
flat_args!(A: a, B: b);
flat_args!(A: a, B: b, C: c);
flat_args!(A: a, B: b, C: c, D: d);

/// Declare a native callback with the same Rust types used by registration.
/// A fallible closure uses the descriptor of its success type.
pub fn native_declaration<A: Arguments, R: Output>(
    id: &str,
    name: &str,
    kind: CallKind,
) -> Descriptor {
    let mut types = Vec::new();
    A::types(&mut types);
    declaration(id, name, Direction::Native, kind, &types, R::TYPE)
}

fn read<A: Arguments>(frame: &[u8], count: usize) -> Result<A, Failure> {
    let invalid = |error| error::invalid(&error, STAGE, None);
    let mut reader = arguments(frame, count).map_err(invalid)?;
    let mut index = 0;
    let args = A::read(&mut reader, &mut index).map_err(invalid)?;
    reader.leave();
    reader.finish("$.args").map_err(invalid)?;
    Ok(args)
}

impl Runtime {
    fn register_typed<A: Arguments, R: Output>(
        &self,
        owner: Owner,
        id: &str,
        body: impl FnOnce(usize, bool) -> Native,
    ) -> Result<Callback, u32> {
        let row = self.native_row(id).ok_or(11u32)?;
        let mut types = Vec::new();
        A::types(&mut types);
        let params = list(member(&row.callback, "params"));
        if params.len() != types.len()
            || params
                .iter()
                .zip(types)
                .any(|(param, ty)| *member(param, "type") != ty.descriptor())
            || *member(&row.callback, "result") != R::TYPE.descriptor()
        {
            return Err(11);
        }
        self.register_native_row(
            owner,
            row.index as usize,
            body(params.len(), self.has_stack()),
        )
    }

    /// Register a single-entry native closure with the exact sealed signature.
    pub fn register_native_once<A: Arguments, R: Output>(
        &self,
        owner: Owner,
        id: &str,
        body: impl CallOnce<A, R> + 'static,
    ) -> Result<Callback, u32> {
        self.register_typed::<A, R>(owner, id, |count, stack| {
            Native::Once(Box::new(move |frame, writer| {
                body.call_once(read::<A>(frame, count)?)
                    .encode(writer, stack)
            }))
        })
    }

    /// Register a native closure with exclusive mutable entry on its owner.
    pub fn register_native_mut<A: Arguments, R: Output>(
        &self,
        owner: Owner,
        id: &str,
        mut body: impl CallMut<A, R> + 'static,
    ) -> Result<Callback, u32> {
        self.register_typed::<A, R>(owner, id, |count, stack| {
            Native::Mut(Box::new(move |frame, writer| {
                body.call_mut(read::<A>(frame, count)?)
                    .encode(writer, stack)
            }))
        })
    }

    /// Register a repeatable native closure on its owner.
    pub fn register_native_fn<A: Arguments, R: Output>(
        &self,
        owner: Owner,
        id: &str,
        body: impl CallFn<A, R> + 'static,
    ) -> Result<Callback, u32> {
        self.register_typed::<A, R>(owner, id, |count, stack| {
            Native::Fn(Box::new(move |frame, writer| {
                body.call(read::<A>(frame, count)?).encode(writer, stack)
            }))
        })
    }

    /// Revoke an owner-bound Rust callback. An active body remains live
    /// through its return, and a queued invocation must look up the ticket again.
    pub fn revoke_callback(&self, owner: Owner, ticket: Callback) -> Result<(), u32> {
        self.is_closing(owner)?;
        if ticket.owner().is_some_and(|bound| bound != owner) {
            return Err(4);
        }
        super::revoke(owner, ticket.raw())
    }
}
