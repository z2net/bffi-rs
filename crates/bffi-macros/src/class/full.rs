//! Generate class adapters using the full-1 value and delivery evidence.
use proc_macro2::TokenStream;
use quote::{format_ident, quote};
use syn::{FnArg, ImplItem, ItemImpl, Pat, ReturnType, parse::Parser, spanned::Spanned};

use crate::support::full as source;

#[derive(Default)]
struct Options {
    id: Option<String>,
    name: Option<String>,
    flavor: Option<String>,
    shared: bool,
    clone: bool,
    capacity: Option<u32>,
    max_bytes: Option<u32>,
}

pub(crate) fn expand(attrs: TokenStream, item: TokenStream) -> syn::Result<TokenStream> {
    let mut options = Options::default();
    syn::meta::parser(|meta| {
        let key = &meta.path;
        if key.is_ident("id") {
            options.id = Some(meta.value()?.parse::<syn::LitStr>()?.value());
        } else if key.is_ident("name") {
            options.name = Some(meta.value()?.parse::<syn::LitStr>()?.value());
        } else if key.is_ident("flavor") {
            options.flavor = Some(meta.value()?.parse::<syn::LitStr>()?.value());
        } else if key.is_ident("shared") {
            options.shared = true;
        } else if key.is_ident("clone") {
            options.clone = true;
        } else if key.is_ident("tag") {
            let _: syn::LitInt = meta.value()?.parse()?;
        } else if key.is_ident("pool") {
            meta.parse_nested_meta(|meta| {
                let value = meta.value()?.parse::<syn::LitInt>()?.base10_parse()?;
                if meta.path.is_ident("capacity") {
                    options.capacity = Some(value);
                } else if meta.path.is_ident("max_bytes") {
                    options.max_bytes = Some(value);
                } else {
                    return Err(meta.error("expected capacity or max_bytes"));
                }
                Ok(())
            })?;
        } else {
            return Err(meta.error("unsupported full-1 class option"));
        }
        Ok(())
    })
    .parse2(attrs)?;
    let mut item: ItemImpl = syn::parse2(item)?;
    let ty = item.self_ty.clone();
    let fail = |message| syn::Error::new(ty.span(), message);
    if item.trait_.is_some()
        || !item.generics.params.is_empty()
        || item.generics.where_clause.is_some()
    {
        return Err(fail(
            "expected an inherent implementation of a concrete class",
        ));
    }
    let rust_name = source::name(&ty).ok_or_else(|| fail("expected a named class"))?;
    let name = options.name.take().unwrap_or(rust_name.clone());
    let id = options.id.take().unwrap_or(name.clone());
    let flavor = options.flavor.take().unwrap_or_else(|| "instance".into());
    if !matches!(flavor.as_str(), "instance" | "async_owned" | "callable") {
        return Err(fail("expected instance, async_owned or callable"));
    }
    let pool = match (options.capacity, options.max_bytes) {
        (None, None) => None,
        (Some(capacity), Some(bytes))
            if (1..=1024).contains(&capacity)
                && (capacity..=(64 << 20)).contains(&bytes)
                && !options.shared
                && !options.clone
                && flavor == "instance" =>
        {
            Some((capacity, bytes))
        }
        _ => return Err(fail("invalid full-1 pool configuration")),
    };
    let arc = options.shared || flavor == "async_owned";
    let storage = if arc {
        format_ident!("shared")
    } else {
        format_ident!("local")
    };
    let mut constructor = None;
    let mut getters = Vec::new();
    let mut methods = Vec::new();
    let mut declarations = Vec::new();
    let (mut task, mut streams, mut exclusive) = (false, false, false);
    for member in &mut item.items {
        let ImplItem::Fn(method) = member else {
            continue;
        };
        let mut is_constructor = false;
        let mut is_getter = false;
        let mut receiver = None;
        let mut mode = None;
        let mut member_name = None;
        let mut member_id = None;
        let mut stream = false;
        let mut attrs = Vec::new();
        for attr in std::mem::take(&mut method.attrs) {
            if attr.path().is_ident("bffi_constructor") {
                is_constructor = true;
            } else if attr.path().is_ident("bffi_getter") {
                is_getter = true;
            } else if attr.path().is_ident("bffi_export") {
                if matches!(attr.meta, syn::Meta::List(_)) {
                    attr.parse_nested_meta(|meta| {
                        if meta.path.is_ident("stream") {
                            stream = true;
                            return Ok(());
                        }
                        let value = meta.value()?.parse::<syn::LitStr>()?.value();
                        if meta.path.is_ident("receiver") {
                            receiver = Some(value);
                        } else if meta.path.is_ident("mode") {
                            mode = Some(value);
                        } else if meta.path.is_ident("name") {
                            member_name = Some(value);
                        } else if meta.path.is_ident("id") {
                            member_id = Some(value);
                        } else {
                            return Err(meta.error("unsupported full-1 method option"));
                        }
                        Ok(())
                    })?;
                }
            } else {
                attrs.push(attr);
            }
        }
        method.attrs = attrs;
        let signature = &mut method.sig;
        let err = |message| syn::Error::new(signature.ident.span(), message);
        if !is_constructor && !is_getter && !matches!(method.vis, syn::Visibility::Public(_)) {
            continue;
        }
        if signature.unsafety.is_some()
            || signature.abi.is_some()
            || !signature.generics.params.is_empty()
            || signature.generics.where_clause.is_some()
        {
            return Err(err("expected a concrete safe class member"));
        }
        let mode = mode.unwrap_or_else(|| {
            if stream {
                "pull"
            } else if signature.asyncness.is_some() {
                "task"
            } else {
                "sync"
            }
            .into()
        });
        let receiver =
            receiver.unwrap_or_else(|| if is_constructor { "none" } else { "read" }.into());
        let resource = match mode.as_str() {
            "task"
                if flavor == "async_owned"
                    && signature.asyncness.is_some()
                    && receiver == "read" =>
            {
                "task"
            }
            "sync" if signature.asyncness.is_none() && is_constructor => "instance",
            "sync" if signature.asyncness.is_none() => "buffer",
            "iter" | "pull" | "push"
                if !is_constructor
                    && !is_getter
                    && pool.is_none()
                    && (signature.asyncness.is_none() || mode == "push")
                    && receiver == "read" =>
            {
                "stream"
            }
            _ => return Err(err("invalid class delivery mode")),
        };
        task |= mode == "task";
        streams |= resource == "stream";
        exclusive |= matches!(receiver.as_str(), "write" | "take" | "box");
        let actual = signature.receiver();
        let receiver_ok = match (receiver.as_str(), actual) {
            ("none", None) => is_constructor,
            ("read", Some(value)) if mode == "task" || signature.asyncness.is_some() => {
                arc && value.colon_token.is_some()
                    && source::name(&value.ty).as_deref() == Some("Arc")
            }
            ("read", Some(value)) => value.reference.is_some() && value.mutability.is_none(),
            ("write", Some(value)) => {
                !arc && flavor == "instance"
                    && pool.is_none()
                    && value.reference.is_some()
                    && value.mutability.is_some()
            }
            ("take", Some(value)) => {
                !arc && flavor == "instance"
                    && pool.is_none()
                    && value.reference.is_none()
                    && value.colon_token.is_none()
            }
            ("box", Some(value)) => {
                !arc && flavor == "instance"
                    && pool.is_none()
                    && value.colon_token.is_some()
                    && source::name(&value.ty).as_deref() == Some("Box")
            }
            _ => false,
        };
        if !receiver_ok || (pool.is_some() && receiver != "read" && !is_constructor) {
            return Err(err(
                "class receiver does not match its declared ownership and mode",
            ));
        }
        let fn_name = signature.ident.clone();
        let js_name = member_name.unwrap_or_else(|| {
            if is_constructor {
                "constructor".into()
            } else {
                fn_name.to_string()
            }
        });
        let member_id = member_id.unwrap_or_else(|| js_name.clone());
        let unit_ty = syn::parse_quote!(());
        let declared: &syn::Type = match &signature.output {
            ReturnType::Default => &unit_ty,
            ReturnType::Type(_, ty) => ty.as_ref(),
        };
        let (result, failure) =
            crate::typed::split(declared).map_or((declared, None), |(ok, err)| (ok, Some(err)));
        if is_constructor && (source::name(result).as_deref() != Some("Self") || failure.is_some())
        {
            return Err(err("constructor must return Self"));
        }
        if is_getter
            && (mode != "sync"
                || failure.is_some()
                || source::scalar(result).is_none()
                || signature.inputs.len() != 1)
        {
            return Err(err(
                "getter must be an infallible, zero-argument primitive method",
            ));
        }
        let async_push = mode == "push" && signature.asyncness.is_some();
        let mut args = signature.inputs.iter_mut().filter_map(|arg| match arg {
            FnArg::Typed(value) => Some(value),
            FnArg::Receiver(_) => None,
        });
        let item = if resource == "stream" {
            if async_push {
                let context = args.next().ok_or_else(|| err("push method needs Ctx<T>"))?;
                crate::stream_fn::ctx_item_type(&context.ty)
                    .ok_or_else(|| err("push method needs Ctx<T>"))?
            } else {
                crate::stream_fn::parse_impl_iterator(result)?
            }
        } else {
            result
        };
        let (wire_ty, item_error) = if resource == "stream" {
            crate::typed::split(item).map_or((item, None), |(ok, err)| (ok, Some(err)))
        } else {
            (item, None)
        };
        let result_desc = if is_constructor {
            quote!(schema::handle("instance", #id))
        } else {
            source::descriptor(wire_ty, 0)?
        };
        let error_desc = failure.map_or(
            quote!(Descriptor::Null),
            |ty| quote!(families.descriptor::<#ty>()),
        );
        let item_desc = item_error.map_or(
            quote!(Descriptor::Null),
            |ty| quote!(families.descriptor::<#ty>()),
        );
        let mut params = Vec::new();
        let mut reads = Vec::new();
        let mut calls = Vec::new();
        for (index, arg) in args.enumerate() {
            let Pat::Ident(param) = arg.pat.as_ref() else {
                return Err(err("expected a named parameter"));
            };
            let rust_ty = &*arg.ty;
            let name = param.ident.to_string();
            let value = format_ident!("arg_{index}");
            let path = format!("$.args[{index}]");
            let mut callback = None;
            let mut attrs = Vec::new();
            for attr in std::mem::take(&mut arg.attrs) {
                if attr.path().is_ident("bffi_callback") {
                    if callback.is_some() {
                        return Err(err("duplicate callback slot"));
                    }
                    callback = Some(attr.parse_args::<syn::LitStr>()?.value());
                } else {
                    attrs.push(attr);
                }
            }
            arg.attrs = attrs;
            let (desc, read, borrowed) = if let Some(id) = callback {
                if mode != "sync" || !matches!(receiver.as_str(), "none" | "read") || pool.is_some()
                {
                    return Err(err("callback slot is incompatible with this member"));
                }
                let read = quote!(context.callback(#id, reader.callback_ticket(#path)?, #path)?);
                let read = if source::scalar(rust_ty).as_deref() == Some("u64") {
                    quote!((#read).raw())
                } else {
                    read
                };
                (quote!(schema::handle("callback", #id)), read, false)
            } else {
                crate::full::read_param(rust_ty, quote!(reader), quote!(#path))?
            };
            let (access, read, call) =
                match (borrowed, mode.as_str(), source::name(rust_ty).as_deref()) {
                    (true, "sync", _) => ("borrow-call", read, quote!(#value)),
                    (true, _, Some("Option")) => (
                        "copy-before-return",
                        quote!((#read).map(value::owned_view)),
                        quote!(#value.as_deref()),
                    ),
                    (true, _, _) => (
                        "copy-before-return",
                        quote!(value::owned_view(#read)),
                        quote!(#value.as_ref()),
                    ),
                    _ => (
                        "value",
                        quote!({ let arg: #rust_ty = #read; arg }),
                        quote!(#value),
                    ),
                };
            params.push(quote!(schema::param(#name, #desc, #access)));
            reads.push(quote!(let #value = #read;));
            calls.push(call);
        }
        let count = params.len();
        if is_constructor && pool.is_some() && count != 0 {
            return Err(err("pool factory cannot have arguments"));
        }
        let row_module = format_ident!("row_{fn_name}");
        let receiver_code = match receiver.as_str() {
            "none" => quote!(),
            "read" if mode == "task" || async_push => quote! {
                let Receiver::Read(value) = receiver else { return Err(invalid_receiver()); };
                let value = value.arc::<#ty>().ok_or_else(invalid_receiver)?;
            },
            "read" => quote! {
                let Receiver::Read(value) = receiver else { return Err(invalid_receiver()); };
                let value = value.get::<#ty>().ok_or_else(invalid_receiver)?;
            },
            "write" => quote! {
                let Receiver::Write(Value::Local(value)) = receiver else { return Err(invalid_receiver()); };
                let value = value.downcast_mut::<#ty>().ok_or_else(invalid_receiver)?;
            },
            "take" | "box" => {
                let deref = (receiver == "take").then(|| quote!(let value = *value;));
                quote! {
                    let Receiver::Take(Value::Local(value)) = receiver else { return Err(invalid_receiver()); };
                    let value = value.downcast::<#ty>().map_err(|_| invalid_receiver())?;
                    #deref
                }
            }
            _ => return Err(err("unknown receiver")),
        };
        let call = if is_constructor {
            quote!(<#ty>::#fn_name(#(#calls),*))
        } else {
            quote!(value.#fn_name(#(#calls),*))
        };
        let width = match source::scalar(wire_ty).as_deref() {
            Some("bool") => 2usize,
            Some("i64" | "u64" | "u32" | "f32" | "f64") => 9,
            Some(_) => 5,
            None if source::unit(wire_ty) => 1,
            None if source::nonzero(wire_ty).is_some() => 10,
            None => 64 << 20,
        };
        let unit = source::unit(wire_ty);
        let stage = if mode == "task" {
            "async.attach"
        } else {
            "sync.call"
        };
        let item_map = if item_error.is_some() {
            quote!(match item {
                Ok(item) => codec.item(&item, ::bffi::full::contract::WIRE_BYTES),
                Err(error) => codec.item_error(error),
            })
        } else {
            quote!(codec.item(&item, ::bffi::full::contract::WIRE_BYTES))
        };
        let convert = failure.map(
            |_| quote!(let output = output.map_err(|error| codec.stream_error(error, #stage))?;),
        );
        let body = match mode.as_str() {
            "sync" if is_constructor => quote!(Ok(Output::Instance(Value::#storage(#call)))),
            "sync" => quote! {
                let output = #call;
                #convert
                output.write(writer, "$.result").map_err(|invalid| error::encoding(&invalid, #stage, None))?;
                Ok(Output::Frame)
            },
            "task" => {
                let convert = failure.map(
                    |_| quote!(let output = output.map_err(|error| codec.task_error(error))?;),
                );
                quote! {
                    delivery::require_async_feature();
                    Ok(Output::Delivery(delivery::Start::Task(Box::pin(async move {
                        let output = #call.await;
                        #convert
                        codec.task(output, #unit)
                    }))))
                }
            }
            "iter" | "pull" => {
                let iter = mode == "iter";
                quote! {
                    delivery::require_stream_feature();
                    let output = #call;
                    #convert
                    let source = output.map(move |item| #item_map);
                    Ok(Output::Delivery(delivery::Start::Pull { iter: #iter, source: Box::new(source) }))
                }
            }
            "push" => {
                let item_width = if item_error.is_some() {
                    width.max(1 << 20)
                } else {
                    width.min((64 << 20) - 10)
                };
                let start = if async_push {
                    let convert = failure.map(|_| quote!(let output = output.map_err(|error| codec.stream_error(error, delivery::NEXT))?;));
                    quote! {
                        let output = value.#fn_name(context, #(#calls),*).await;
                        #convert
                        let _: () = output;
                    }
                } else {
                    quote! {
                        for item in output {
                            context.push(item).await.map_err(|error| error::framework(
                                error.status_u32(), delivery::NEXT, "producer push failed", "$.stream", 0))?;
                        }
                    }
                };
                let setup = (!async_push).then(|| quote!(let output = #call; #convert));
                quote! {
                    delivery::require_push_feature();
                    #setup
                    Ok(Output::Delivery(delivery::Start::Push(Box::new(move |stream| {
                        let item_codec = codec.items();
                        let mut context = delivery::Ctx::new(stream, #item_width, move |item: #item| {
                            let codec = &item_codec;
                            #item_map
                        });
                        Box::pin(async move { #start Ok(()) })
                    }))))
                }
            }
            _ => return Err(err("unknown delivery mode")),
        };
        let width = if is_constructor || (mode == "task" && unit) {
            0
        } else {
            width
        };
        let getter = if is_getter {
            let repr = source::scalar(result).ok_or_else(|| err("expected scalar"))?;
            let bits = match repr.as_str() {
                "f32" | "f64" => quote!({
                    let x = f64::from(x);
                    if x.is_nan() {
                        0x7ff8000000000000
                    } else {
                        x.to_bits()
                    }
                }),
                _ => quote!(x as u64),
            };
            quote! {
                pub(super) const GET: sync::Getter=sync::Getter{
                    id:#member_id, repr:#repr, read:|value|{
                        let value=value.get::<#ty>().ok_or_else(invalid_receiver)?;
                        let x:#result=value.#fn_name();
                        Ok(#bits)
                    }
                };
            }
        } else {
            quote!()
        };
        declarations.push(quote! {
            mod #row_module {
                #getter
                use super::*;
                pub(super) fn descriptor(families: &error::Families) -> Descriptor {
                    let _ = families;
                    schema::object([
                        ("id", schema::text(#member_id)), ("name", schema::text(#js_name)),
                        ("mode", schema::text(#mode)), ("receiver", schema::text(#receiver)),
                        ("route", schema::text("frame")), ("resource", schema::text(#resource)),
                        ("params", schema::array(vec![#(#params),*])),
                        ("result", #result_desc), ("failure", #error_desc), ("itemFailure", #item_desc),
                        ("batch", Descriptor::Bool(false)),
                    ])
                }
                pub(super) const ROW: instance::Row = instance::Row { descriptor, prepare, result_bytes: #width };

                fn prepare<'a>(
                    frame: &'a [u8], context: &sync::CallContext<'_>, _: &delivery::Codec,
                ) -> Result<instance::Prepared<'a>, error::Failure> {
                    let _ = context;
                    let invalid = |invalid| error::invalid(&invalid, #stage, None);
                    let mut reader = sync::arguments(frame, #count).map_err(invalid)?;
                    let prepared = (|| -> value::Checked<_> {
                        #(#reads)*
                        Ok(move |receiver: Receiver<'_>, codec: delivery::Codec, writer: &mut value::Writer| {
                            let _ = (&receiver, &codec, &writer);
                            #receiver_code
                            #body
                        })
                    })().map_err(invalid)?;
                    reader.leave();
                    reader.finish("$.args").map_err(invalid)?;
                    Ok(Box::new(prepared))
                }
            }
        });
        if is_constructor {
            if constructor.replace((row_module, fn_name)).is_some() {
                return Err(err("multiple class constructors"));
            }
        } else if is_getter {
            getters.push((member_id, row_module));
        } else {
            methods.push((member_id, row_module));
        }
    }
    let (ctor, factory) =
        constructor.ok_or_else(|| fail("a class requires one bffi_constructor"))?;
    getters.sort_by(|a, b| a.0.cmp(&b.0));
    methods.sort_by(|a, b| a.0.cmp(&b.0));
    let getters = getters
        .into_iter()
        .map(|(_, module)| module)
        .collect::<Vec<_>>();
    let methods = methods
        .into_iter()
        .map(|(_, module)| module)
        .collect::<Vec<_>>();
    let module = format_ident!("bffi_full_class_{rust_name}");
    let shared = options.shared;
    let ownership = if shared { "shared" } else { "local" };
    let clone = options.clone;
    let clone_fn = if clone {
        quote!(Some(|value| value.get::<#ty>().map(|value| Value::#storage(<#ty as Clone>::clone(value)))))
    } else {
        quote!(None)
    };
    let pool_desc = pool.map_or(quote!(Descriptor::Null), |(capacity, bytes)| {
        quote!(schema::object([("capacity", Descriptor::Number(#capacity)), ("maxBytes", Descriptor::Number(#bytes))]))
    });
    let pool_binding = pool.map_or(quote!(None), |(capacity, bytes)| {
        quote!(Some(instance::Pool {
            capacity: #capacity as usize, max_bytes: #bytes as usize,
            factory: || Value::local(<#ty>::#factory()),
            reset: |value| {
                let Value::Local(value) = value else { return Err(::bffi::BffiError::new(::bffi::ErrorCode::InvalidArgument, "invalid pool object")); };
                let value = value.downcast_mut::<#ty>().ok_or_else(|| ::bffi::BffiError::new(::bffi::ErrorCode::InvalidArgument, "invalid pool object"))?;
                <#ty as instance::Poolable>::reset(value)
            },
            weight: |value| value.get::<#ty>().map_or(u64::MAX, <#ty as instance::Poolable>::retained_bytes),
        }))
    });
    let selectors = [
        ("getter", !getters.is_empty()),
        ("task", task),
        ("stream", streams),
        ("exclusive", exclusive),
        ("clone", clone),
        ("shared", shared),
        ("pool", pool.is_some()),
    ]
    .into_iter()
    .map(|(kind, emit)| {
        let selector = format_ident!("__bffi_full_class_{kind}_{rust_name}");
        let body = if emit {
            quote!($emit!();)
        } else {
            quote!($($rest)*)
        };
        quote! {
            macro_rules! #selector { ($emit:ident; $($rest:tt)*) => { #body }; }
            pub(crate) use #selector;
        }
    });
    Ok(quote! {
        #item
        #(#selectors)*
        #[doc(hidden)]
        #[allow(non_snake_case, unused_imports, dead_code)]
        pub(crate) mod #module {
            use super::*;
            use ::bffi::full::{contract::Descriptor, delivery, error, instance::{self, Output, Receiver, Value},
                schema, sync, value::{self, Wire}};
            pub const ID: &str = #id;
            pub const GETTERS:sync::GetterTable=sync::GetterTable{class:ID,rows:&[#(#getters::GET),*]};
            pub const CLASS: instance::Class = instance::Class {
                descriptor, rows: &[#ctor::ROW, #(#getters::ROW,)* #(#methods::ROW,)*],
                shared: #shared, clone_value: #clone_fn, pool: #pool_binding,
            };
            fn descriptor(families: &error::Families) -> Descriptor {
                instance::require_class_feature();
                schema::object([
                    ("id", schema::text(#id)), ("name", schema::text(#name)),
                    ("constructor", #ctor::descriptor(families)),
                    ("getters", schema::array(vec![#(#getters::descriptor(families)),*])),
                    ("methods", schema::array(vec![#(#methods::descriptor(families)),*])),
                    ("release", schema::text("release")), ("flavor", schema::text(#flavor)),
                    ("ownership", schema::text(#ownership)), ("clone", Descriptor::Bool(#clone)),
                    ("pool", #pool_desc),
                ])
            }
            fn invalid_receiver() -> error::Failure {
                error::framework(4, "sync.call", "invalid class receiver", "$.self", 0)
            }
            #(#declarations)*
        }
    })
}
