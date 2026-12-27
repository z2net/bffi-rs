//! Opt-in full-1 exports use the same Rust function for frame and direct.
use proc_macro2::TokenStream;
use quote::{format_ident, quote};
use syn::{
    FnArg, Ident, ItemFn, LitStr, Pat, ReturnType, Token, Type,
    parse::{Parse, ParseStream},
};

use crate::support::full as source;

#[derive(Default)]
struct Options {
    id: Option<LitStr>,
    name: Option<LitStr>,
    batch: bool,
    stream: bool,
    mode: Option<LitStr>,
}

impl Parse for Options {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        let mut options = Self::default();
        while !input.is_empty() {
            let option: Ident = input.parse()?;
            match option.to_string().as_str() {
                "batch" if !options.batch => options.batch = true,
                "stream" if !options.stream => options.stream = true,
                "mode" if options.mode.is_none() => {
                    input.parse::<Token![=]>()?;
                    options.mode = Some(input.parse()?);
                }
                "name" if options.name.is_none() => {
                    input.parse::<Token![=]>()?;
                    options.name = Some(input.parse()?);
                }
                "id" if options.id.is_none() => {
                    input.parse::<Token![=]>()?;
                    options.id = Some(input.parse()?);
                }
                _ => {
                    return Err(syn::Error::new_spanned(
                        option,
                        "unsupported full-1 export option",
                    ));
                }
            }
            if !input.is_empty() {
                input.parse::<Token![,]>()?;
            }
        }
        Ok(options)
    }
}

pub(crate) fn read_param(
    ty: &Type,
    reader: TokenStream,
    path: TokenStream,
) -> syn::Result<(TokenStream, TokenStream, bool)> {
    if source::name(ty).as_deref() == Some("Option") {
        let args = crate::support::classify::generic_args(ty);
        if let [item] = args.as_slice() {
            if source::name(item).as_deref() == Some("Option") {
                return Err(syn::Error::new_spanned(item, "nested Option"));
            }
            let (desc, read, borrowed) = read_param(item, reader.clone(), path.clone())?;
            return Ok((
                quote!(schema::item("option", #desc)),
                quote! {
                    if #reader.peek() == Some(0) {
                        #reader.tag(0, #path)?;
                        None
                    } else { Some(#read) }
                },
                borrowed,
            ));
        }
    }
    if let Type::Reference(reference) = ty {
        if reference.mutability.is_none() {
            let item = &*reference.elem;
            if source::name(item).as_deref() == Some("str") {
                return Ok((
                    source::descriptor(item, 0)?,
                    quote!(#reader.text(true, #path)?),
                    true,
                ));
            }
            if source::bytes(item) {
                return Ok((
                    source::descriptor(item, 0)?,
                    quote!(#reader.block(6, #path)?),
                    true,
                ));
            }
        }
        return Err(syn::Error::new_spanned(ty, "expected scoped &str or &[u8]"));
    }
    let desc = source::descriptor(ty, 0)?;
    Ok((
        desc,
        quote!(<#ty as Wire>::read(&mut #reader, #path)?),
        false,
    ))
}

pub fn export(options: TokenStream, item: TokenStream) -> syn::Result<TokenStream> {
    let options: Options = syn::parse2(options)?;
    let mut function: ItemFn = syn::parse2(item)?;
    if options.stream || options.mode.is_some() || function.sig.asyncness.is_some() {
        return delivery_export(options, function);
    }
    let signature = &mut function.sig;
    if signature.asyncness.is_some()
        || signature.unsafety.is_some()
        || signature.abi.is_some()
        || !signature.generics.params.is_empty()
        || signature.generics.where_clause.is_some()
    {
        return Err(syn::Error::new_spanned(
            &*signature,
            "expected a concrete safe full-1 sync function",
        ));
    }
    let name = signature.ident.clone();
    let js_name = options
        .name
        .map(|name| name.value())
        .unwrap_or_else(|| name.to_string());
    let id = options
        .id
        .map(|id| id.value())
        .unwrap_or_else(|| js_name.clone());
    let module = format_ident!("bffi_full_{}", name);
    let direct_macro = format_ident!("__bffi_full_direct_{}", name);
    let batch_macro = format_ident!("__bffi_full_batch_{}", name);
    let unit = syn::parse_quote!(());
    let declared: &syn::Type = match &signature.output {
        ReturnType::Default => &unit,
        ReturnType::Type(_, ty) => ty.as_ref(),
    };
    let result = crate::typed::split(declared).ok();
    let ret = result.map_or(declared, |(ok, _)| ok);
    let result_desc = source::descriptor(ret, 0)?;
    let mut parameters = Vec::new();
    let mut inputs = Vec::new();
    let mut preflight = Vec::new();
    let mut direct_slots = Vec::new();
    let mut direct_conv = Vec::new();
    let mut direct_types = Vec::new();
    let mut names = Vec::new();
    let mut direct = result.is_none()
        && (source::unit(ret) || source::direct(ret))
        && signature.inputs.len() <= 2;
    let mut batch_eligible =
        source::unit(ret) || source::scalar(ret).is_some() || source::nonzero(ret).is_some();
    let mut needs_context = false;
    for (i, argument) in signature.inputs.iter_mut().enumerate() {
        let FnArg::Typed(argument) = argument else {
            return Err(syn::Error::new_spanned(&*argument, "unexpected receiver"));
        };
        let Pat::Ident(param) = &*argument.pat else {
            return Err(syn::Error::new_spanned(
                &*argument,
                "expected a named parameter",
            ));
        };
        let ty = &*argument.ty;
        let slot = format_ident!("arg_{i}");
        let name = param.ident.to_string();
        let path = format!("$.args[{i}]");
        let mut callback = None;
        let mut attrs = Vec::new();
        for attr in std::mem::take(&mut argument.attrs) {
            if attr.path().is_ident("bffi_callback") {
                if callback.is_some() {
                    return Err(syn::Error::new_spanned(attr, "duplicate bffi_callback"));
                }
                callback = Some(attr.parse_args::<LitStr>()?);
            } else {
                attrs.push(attr);
            }
        }
        argument.attrs = attrs;
        let (desc, read, borrowed) = if let Some(target) = callback {
            needs_context = true;
            let checked = quote!(context.callback(#target, reader.callback_ticket(#path)?, #path)?);
            let read = if source::scalar(ty).as_deref() == Some("u64") {
                quote!((#checked).raw())
            } else {
                checked
            };
            (quote!(schema::handle("callback", #target)), read, false)
        } else {
            read_param(ty, quote!(reader), quote!(#path))?
        };
        let access = if borrowed { "borrow-call" } else { "value" };
        parameters.push(quote!(schema::param(#name, #desc, #access)));
        inputs.push(quote!(let #slot: #ty = #read;));
        direct &= !needs_context && !borrowed && source::direct(ty);
        batch_eligible &= !needs_context
            && !borrowed
            && (source::scalar(ty).is_some() || source::nonzero(ty).is_some());
        preflight.push(quote!(let _ = <#ty as Wire>::read(reader, &value::at(path, #i))?;));
        if source::scalar(ty).as_deref() == Some("bool") {
            direct_slots.push(quote!(#slot: ::core::primitive::u8));
            direct_types.push(quote!(::core::primitive::u8));
            direct_conv.push(quote! {
                let #slot = match #slot {
                    0 => false, 1 => true,
                    _ => return Err(::bffi::full::value::Invalid::shape(#path, "invalid ABI bool")),
                };
            });
        } else {
            let primitive = source::scalar(ty).map(|repr| format_ident!("{repr}"));
            direct_slots.push(quote!(#slot: ::core::primitive::#primitive));
            direct_types.push(quote!(::core::primitive::#primitive));
        }
        names.push(slot);
    }
    let batch = options.batch;
    if batch && !batch_eligible {
        return Err(syn::Error::new_spanned(
            &*signature,
            "batch requires scalar, NonZero, or unit values",
        ));
    }
    let route = if direct { "direct" } else { "frame" };
    let failure = if let Some((_, ty)) = result {
        quote!(families.descriptor::<#ty>())
    } else {
        quote!(Descriptor::Null)
    };
    let families_param = if result.is_some() {
        quote!(families)
    } else {
        quote!(_families)
    };
    let unwrap = result.map(|_| {
        quote! {
            let value = value.map_err(|error| families.encode(error, stage, path, stack))?;
        }
    });
    let result_bytes = if source::unit(ret) {
        1usize
    } else if let Some(repr) = source::nonzero(ret) {
        if matches!(repr.as_str(), "i64" | "u64" | "u32") {
            10
        } else {
            6
        }
    } else {
        match source::scalar(ret).as_deref() {
            Some("bool") => 2,
            Some("i64" | "u64" | "u32" | "f32" | "f64") => 9,
            Some(_) => 5,
            None => 64 << 20,
        }
    };
    let batch_result = if !batch {
        quote!(None)
    } else if result.is_some() {
        quote!(Some(errors::MAX_ERROR))
    } else {
        quote!(Some(#result_bytes))
    };
    let count = inputs.len();
    let preflight_body = if batch {
        quote! {
            sync::validate_batch_record(reader, #count, path)?;
            #(#preflight)*
            reader.leave();
            Ok(())
        }
    } else {
        quote!(Err(value::Invalid::shape(
            path,
            "row has no batch admission"
        )))
    };
    let preflight_param = if batch {
        quote!(reader)
    } else {
        quote!(_reader)
    };
    let context = if needs_context {
        quote!(context)
    } else {
        quote!(_context)
    };
    let stack_param = if result.is_some() {
        quote!(stack)
    } else {
        quote!(_stack)
    };
    let direct_export = if direct {
        quote! {
            macro_rules! #direct_macro {
                (fast $symbol:ident, $index:literal, $runtime:path, $body:path) => {
                    /// # Safety
                    /// Reply must be initialized, exclusive, stable and writable for 4120 bytes.
                    #[unsafe(no_mangle)]
                    pub unsafe extern "C" fn $symbol(owner:u64,#(#direct_slots,)* reply:*mut u8,capacity:u32)->u32{
                        unsafe {::bffi::full::sync::scalar_export(reply,capacity,||{
                            let Ok(runtime)=($runtime)() else{return 19;};
                            runtime.scalar_direct(owner,$index,reply,||{
                                #(#direct_conv)*
                                ($body)(#(#names),*)
                            })
                        })}
                    }
                    const _:unsafe extern "C" fn(u64,#(#direct_types,)* *mut u8,u32)->u32=$symbol;
                };
                ($symbol:ident, $index:literal, $runtime:path, $body:path) => {
                    /// Invoke this binding directly on its owner thread.
                    ///
                    /// # Safety
                    /// Output slots must be aligned, writable and mutually disjoint for the call.
                    #[unsafe(no_mangle)]
                    pub unsafe extern "C" fn $symbol(owner: u64, #(#direct_slots,)*
                        out: *mut u64, err: *mut u64) -> u32
                    {
                        let Ok(runtime) = ($runtime)() else { return 19; };
                        // The ABI caller promises writable slots.
                        unsafe { runtime.direct(owner, $index, out, err, || {
                            #(#direct_conv)*
                            ($body)(#(#names),*)
                        }) }
                    }
                    const _: unsafe extern "C" fn(u64, #(#direct_types,)* *mut u64, *mut u64) -> u32 = $symbol;
                };
            }
            pub(crate) use #direct_macro;
        }
    } else {
        quote! {
            macro_rules! #direct_macro { ($($ignore:tt)*) => {}; }
            pub(crate) use #direct_macro;
        }
    };
    let batch_export = if batch {
        quote! {
            macro_rules! #batch_macro {
                ($runtime:path; $($rest:tt)*) => {
                    /// Execute a batch of calls on the owner thread.
                    ///
                    /// # Safety
                    /// The input must remain readable and immutable for `len` bytes throughout the call.
                    /// Output slots must be aligned, writable and disjoint from each other and the input.
                    #[unsafe(no_mangle)]
                    pub unsafe extern "C" fn bffi_full1_batch(owner: u64, index: u32,
                        input: *const u8, len: u64, out: *mut u64, err: *mut u64) -> u32
                    {
                        let Ok(runtime) = ($runtime)() else { return 19; };
                        unsafe { runtime.batch(owner, index, input, len, out, err) }
                    }
                };
            }
        }
    } else {
        quote! {
            macro_rules! #batch_macro { ($runtime:path; $($rest:tt)*) => { $($rest)* }; }
        }
    };
    let direct_body = direct.then(|| {
        let original: Vec<_> = signature.inputs.iter().filter_map(|arg| {
            if let FnArg::Typed(arg) = arg { Some(&arg.ty) } else { None }
        }).collect();
        let convert = if source::unit(ret) {
            quote!(invoke_body(#(#names),*); Ok(0))
        } else if source::scalar(ret).as_deref() == Some("bool") {
            quote!(Ok(u64::from(invoke_body(#(#names),*))))
        } else {
            let repr = format_ident!("{}", source::scalar(ret).unwrap_or_default());
            quote!({ let result: ::core::primitive::#repr = invoke_body(#(#names),*); Ok(result as u64) })
        };
        quote! { pub(crate) fn direct_body(#(#names: #original),*) -> value::Checked<u64> { #convert } }
    });

    let delivery_selectors = select_delivery(&name, false, false);
    Ok(quote! {
        #function
        #[doc(hidden)]
        pub(crate) mod #module {
            use super::*;
            use super::#name as invoke_body;
            use ::bffi::full::{contract::Descriptor, schema, sync, value::{self, Wire}, error as errors};

            pub const ID: &str = #id;
            pub const BINDING: sync::Binding = sync::Binding {
                descriptor, run, start: None, preflight, batch_result_bytes: #batch_result,
                result_bytes: #result_bytes,
            };

            fn descriptor(#families_param: &errors::Families) -> Descriptor {
                schema::object([
                    ("id", schema::text(#id)), ("name", schema::text(#js_name)),
                    ("mode", schema::text("sync")), ("receiver", schema::text("none")),
                    ("route", schema::text(#route)), ("resource", schema::text("buffer")),
                    ("params", schema::array(vec![#(#parameters),*])),
                    ("result", #result_desc), ("failure", #failure), ("itemFailure", Descriptor::Null),
                    ("batch", Descriptor::Bool(#batch)),
                ])
            }

            fn run(frame: &[u8], stage: &str, path: Option<&str>, #stack_param: bool,
                #families_param: &errors::Families, #context: &sync::CallContext<'_>, writer: &mut value::Writer)
                -> Result<(), errors::Failure>
            {
                let invalid = |e: value::Invalid| errors::invalid(&e, stage, path);
                let mut reader = sync::arguments(frame, #count).map_err(invalid)?;
                let (#(#names,)*) = (|| -> value::Checked<_> {
                    #(#inputs)*
                    Ok((#(#names,)*))
                })().map_err(invalid)?;
                reader.leave();
                reader.finish("$.args").map_err(invalid)?;
                let value = invoke_body(#(#names),*);
                #unwrap
                Wire::write(&value, writer, "$.result")
                    .map_err(|e| errors::encoding(&e, stage, path))
            }

            fn preflight(#preflight_param: &mut value::Reader<'_>, path: &str) -> value::Checked<()> { #preflight_body }
            #direct_body
        }
        #direct_export
        #batch_export
        #[allow(unused_imports, reason = "an earlier batch selector can end the chain")]
        pub(crate) use #batch_macro;
        #delivery_selectors
    })
}

fn select_delivery(name: &Ident, task: bool, stream: bool) -> TokenStream {
    let selectors = [("task", task), ("stream", stream)]
        .into_iter()
        .map(|(kind, emit)| {
            let name = format_ident!("__bffi_full_{kind}_{}", name);
            let body = if emit {
                quote!($emit!();)
            } else {
                quote!($($rest)*)
            };
            quote! {
                macro_rules! #name { ($emit:ident; $($rest:tt)*) => { #body }; }
                #[allow(unused_imports, reason = "an earlier delivery selector can end the chain")]
                pub(crate) use #name;
            }
        });
    quote!(#(#selectors)*)
}

fn delivery_export(options: Options, function: ItemFn) -> syn::Result<TokenStream> {
    use syn::spanned::Spanned;
    let sig = &function.sig;
    let mode = options.mode.as_ref().map(LitStr::value).unwrap_or_else(|| {
        if options.stream {
            if sig.asyncness.is_some() {
                "push".into()
            } else {
                "pull".into()
            }
        } else {
            "task".into()
        }
    });
    if options.batch
        || sig.unsafety.is_some()
        || sig.abi.is_some()
        || !sig.generics.params.is_empty()
        || sig.generics.where_clause.is_some()
        || !matches!(
            (options.stream, sig.asyncness.is_some(), mode.as_str()),
            (false, true, "task") | (true, true, "push") | (true, false, "pull" | "iter" | "push")
        )
    {
        return Err(syn::Error::new_spanned(
            sig,
            "expected a safe concrete full-1 task or stream",
        ));
    }
    let name = &sig.ident;
    let js_name = options
        .name
        .map(|name| name.value())
        .unwrap_or_else(|| name.to_string());
    let id = options
        .id
        .map(|id| id.value())
        .unwrap_or_else(|| js_name.clone());
    let module = format_ident!("bffi_full_{name}");
    let direct = format_ident!("__bffi_full_direct_{name}");
    let batch = format_ident!("__bffi_full_batch_{name}");
    let selectors = select_delivery(name, mode == "task", options.stream);
    let unit = syn::parse_quote!(());
    let declared: &syn::Type = match &sig.output {
        ReturnType::Default => &unit,
        ReturnType::Type(_, ty) => ty.as_ref(),
    };
    let (returned, failure) = crate::typed::split(declared)
        .map_or((declared, None), |(value, error)| (value, Some(error)));
    let mut arguments = sig.inputs.iter();
    let item_ty = match mode.as_str() {
        "task" => returned,
        "push" if sig.asyncness.is_some() => {
            if !source::unit(returned) {
                return Err(syn::Error::new_spanned(
                    returned,
                    "push producer must return () or Result<(), E>",
                ));
            }
            let Some(FnArg::Typed(context)) = arguments.next() else {
                return Err(syn::Error::new(
                    sig.span(),
                    "push requires full::delivery::Ctx<T> first",
                ));
            };
            crate::stream_fn::ctx_item_type(&context.ty).ok_or_else(|| {
                syn::Error::new_spanned(&context.ty, "expected full::delivery::Ctx<T>")
            })?
        }
        _ => crate::stream_fn::parse_impl_iterator(returned)?,
    };
    let (result, item_failure) = if options.stream {
        crate::typed::split(item_ty).map_or((item_ty, None), |(item, error)| (item, Some(error)))
    } else {
        (item_ty, None)
    };
    let description = source::descriptor(result, 0)?;
    let failure_desc = failure.map_or(
        quote!(Descriptor::Null),
        |ty| quote!(families.descriptor::<#ty>()),
    );
    let item_desc = item_failure.map_or(
        quote!(Descriptor::Null),
        |ty| quote!(families.descriptor::<#ty>()),
    );
    let families = if failure.is_some() || item_failure.is_some() {
        quote!(families)
    } else {
        quote!(_families)
    };
    let mut params = Vec::new();
    let mut reads = Vec::new();
    let mut names = Vec::new();
    let mut calls = Vec::new();
    for (index, arg) in arguments.enumerate() {
        let FnArg::Typed(arg) = arg else {
            return Err(syn::Error::new_spanned(arg, "unexpected receiver"));
        };
        let Pat::Ident(param) = arg.pat.as_ref() else {
            return Err(syn::Error::new_spanned(arg, "expected a named parameter"));
        };
        let slot = format_ident!("arg_{index}");
        let path = format!("$.args[{index}]");
        let (description, read, borrowed) = read_param(&arg.ty, quote!(reader), quote!(#path))?;
        let option = source::name(&arg.ty).as_deref() == Some("Option");
        let (access, read, call) = if borrowed && option {
            (
                "copy-before-return",
                quote!((#read).map(value::owned_view)),
                quote!(#slot.as_deref()),
            )
        } else if borrowed {
            (
                "copy-before-return",
                quote!(value::owned_view(#read)),
                quote!(#slot.as_ref()),
            )
        } else {
            ("value", read, quote!(#slot))
        };
        let param = param.ident.to_string();
        params.push(quote!(schema::param(#param, #description, #access)));
        reads.push(quote!(let #slot = #read;));
        names.push(slot);
        calls.push(call);
    }
    let count = params.len();
    let unit = source::unit(result);
    let failure_map = failure.map(|_| match mode.as_str() {
        "task" => quote!(let output = output.map_err(|error| codec.task_error(error))?;),
        "push" => {
            quote!(let output = output.map_err(|error| codec.stream_error(error, delivery::NEXT))?;)
        }
        _ => quote!(let output = output.map_err(|error| codec.stream_error(error, "sync.call"))?;),
    });
    let item_width = match source::scalar(result).as_deref() {
        Some("bool") => 2usize,
        Some("i64" | "u64" | "u32" | "f32" | "f64") => 9,
        Some(_) => 5,
        None => (64 << 20) - 10,
    };
    let task_width = if mode != "task" || unit {
        0
    } else if source::nonzero(result).is_some() {
        10
    } else if source::scalar(result).is_some() {
        item_width
    } else {
        64 << 20
    };
    let item_width = if item_failure.is_some() {
        item_width.max(1 << 20)
    } else {
        item_width
    };
    let item_map = if item_failure.is_some() {
        quote!(match item {
            Ok(item) => codec.item(&item, ::bffi::full::contract::WIRE_BYTES),
            Err(error) => codec.item_error(error),
        })
    } else {
        quote!(codec.item(&item, ::bffi::full::contract::WIRE_BYTES))
    };
    let (resource, stage, feature, body) = match mode.as_str() {
        "task" => {
            let feature = crate::async_fn::full_feature();
            (
                "task",
                "async.attach",
                feature,
                quote! {
                    Ok(delivery::Start::Task(Box::pin(async move {
                        let output = invoke_body(#(#calls),*).await;
                        #failure_map
                        codec.task(output, #unit)
                    })))
                },
            )
        }
        "push" if sig.asyncness.is_some() => (
            "stream",
            "sync.call",
            quote!(delivery::require_push_feature();),
            quote! {
                Ok(delivery::Start::Push(Box::new(move |stream| {
                    let item_codec = codec.items();
                    let context = delivery::Ctx::new(stream, #item_width, move |item: #item_ty| {
                        let codec = &item_codec;
                        #item_map
                    });
                    Box::pin(async move {
                        let output = invoke_body(context, #(#calls),*).await;
                        #failure_map
                        let _: () = output;
                        Ok(())
                    })
                })))
            },
        ),
        "push" => (
            "stream",
            "sync.call",
            quote!(delivery::require_push_feature();),
            quote! {
                Ok(delivery::Start::Push(Box::new(move |stream| {
                    let item_codec = codec.items();
                    let mut context = delivery::Ctx::new(stream, #item_width, move |item: #item_ty| {
                        let codec = &item_codec;
                        #item_map
                    });
                    Box::pin(async move {
                        let output = invoke_body(#(#calls),*);
                        #failure_map
                        for item in output {
                            context.push(item).await.map_err(|error| error::framework(
                                error.status_u32(), delivery::NEXT, "producer push failed", "$.stream", 0))?;
                        }
                        Ok(())
                    })
                })))
            },
        ),
        _ => {
            let iter = mode == "iter";
            (
                "stream",
                "sync.call",
                quote!(delivery::require_stream_feature();),
                quote! {
                    let output = invoke_body(#(#calls),*);
                    #failure_map
                    let source = output.map(move |item| #item_map);
                    Ok(delivery::Start::Pull { iter: #iter, source: Box::new(source) })
                },
            )
        }
    };
    Ok(quote! {
        #function
        #[doc(hidden)]
        pub(crate) mod #module {
            use super::*;
            use super::#name as invoke_body;
            use ::bffi::full::{contract::Descriptor, delivery, error, schema, sync, value::{self, Wire}};

            pub const ID: &str = #id;
            pub const BINDING: sync::Binding = sync::Binding {
                descriptor, run, start: Some(start), preflight, batch_result_bytes: None, result_bytes: #task_width,
            };

            fn descriptor(#families: &error::Families) -> Descriptor {
                schema::object([
                    ("id", schema::text(#id)), ("name", schema::text(#js_name)),
                    ("mode", schema::text(#mode)), ("receiver", schema::text("none")),
                    ("route", schema::text("frame")), ("resource", schema::text(#resource)),
                    ("params", schema::array(vec![#(#params),*])),
                    ("result", #description), ("failure", #failure_desc), ("itemFailure", #item_desc),
                    ("batch", Descriptor::Bool(false)),
                ])
            }

            fn start(frame: &[u8], codec: delivery::Codec) -> Result<delivery::Start, error::Failure> {
                #feature
                let invalid = |error: value::Invalid| error::invalid(&error, #stage, None);
                let mut reader = sync::arguments(frame, #count).map_err(invalid)?;
                let (#(#names,)*) = (|| -> value::Checked<_> {
                    #(#reads)*
                    Ok((#(#names,)*))
                })().map_err(invalid)?;
                reader.leave();
                reader.finish("$.args").map_err(invalid)?;
                #body
            }

            fn run(_: &[u8], stage: &str, _: Option<&str>, _: bool, _: &error::Families,
                _: &sync::CallContext<'_>, _: &mut value::Writer) -> Result<(), error::Failure>
            {
                Err(error::framework(19, stage, "delivery row", "$.index", 0))
            }

            fn preflight(_: &mut value::Reader<'_>, path: &str) -> value::Checked<()> {
                Err(value::Invalid::shape(path, "delivery row has no batch admission"))
            }
        }
        macro_rules! #direct { ($($ignore:tt)*) => {}; }
        pub(crate) use #direct;
        macro_rules! #batch { ($runtime:path; $($rest:tt)*) => { $($rest)* }; }
        #[allow(unused_imports, reason = "an earlier batch selector can end the chain")]
        pub(crate) use #batch;
        #selectors
    })
}

struct Module {
    fast: bool,
    module: LitStr,
    id: LitStr,
    sha256: syn::Path,
    functions: Vec<Function>,
    types: Vec<Type>,
    classes: Vec<Function>,
    callbacks: Vec<CallbackDecl>,
    registry: bool,
    activity: bool,
    native_stack: bool,
}

struct Function {
    path: syn::Path,
    id: LitStr,
}

impl Parse for Function {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        let path: syn::Path = input.parse()?;
        let id = if input.peek(Token![=>]) {
            input.parse::<Token![=>]>()?;
            input.parse()?
        } else {
            let name = &path
                .segments
                .last()
                .ok_or_else(|| input.error("expected function path"))?
                .ident;
            LitStr::new(&name.to_string(), name.span())
        };
        Ok(Self { path, id })
    }
}

struct CallbackDecl {
    path: syn::Path,
    js: bool,
}

impl Parse for CallbackDecl {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        let direction: Ident = input.parse()?;
        let js = match direction.to_string().as_str() {
            "js" => true,
            "native" => false,
            _ => {
                return Err(syn::Error::new_spanned(
                    direction,
                    "expected js or native callback declaration",
                ));
            }
        };
        Ok(Self {
            path: input.parse()?,
            js,
        })
    }
}

fn bracketed<T: Parse>(input: ParseStream<'_>) -> syn::Result<Vec<T>> {
    let content;
    syn::bracketed!(content in input);
    Ok(content
        .parse_terminated(T::parse, Token![,])?
        .into_iter()
        .collect())
}

impl Parse for Module {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        let mut profile = None;
        let mut module = None;
        let mut id = None;
        let mut sha256 = None;
        let mut functions = None;
        let mut types = None;
        let mut classes = None;
        let mut callbacks = None;
        let mut registry = false;
        let mut activity = false;
        let mut native_stack = false;
        while !input.is_empty() {
            let key: Ident = input.parse()?;
            input.parse::<Token![=]>()?;
            match key.to_string().as_str() {
                "profile" if profile.is_none() => {
                    let p: LitStr = input.parse()?;
                    profile = Some(match p.value().as_str() {
                        "fast-1" => true,
                        "full-1" => false,
                        _ => return Err(syn::Error::new_spanned(p, "expected full-1 or fast-1")),
                    });
                }
                "module" if module.is_none() => module = Some(input.parse()?),
                "id" if id.is_none() => id = Some(input.parse()?),
                "sha256" if sha256.is_none() => sha256 = Some(input.parse()?),
                "functions" if functions.is_none() => functions = Some(bracketed(input)?),
                "types" if types.is_none() => types = Some(bracketed(input)?),
                "registry" => registry = input.parse::<syn::LitBool>()?.value,
                "activity" => activity = input.parse::<syn::LitBool>()?.value,
                "native_stack" => native_stack = input.parse::<syn::LitBool>()?.value,
                "classes" if classes.is_none() => classes = Some(bracketed(input)?),
                "callbacks" if callbacks.is_none() => callbacks = Some(bracketed(input)?),
                _ => {
                    return Err(syn::Error::new_spanned(
                        key,
                        "unknown or duplicate full-1 module option",
                    ));
                }
            }
            if !input.is_empty() {
                input.parse::<Token![,]>()?;
            }
        }
        Ok(Self {
            fast: profile.unwrap_or(false),
            module: module.ok_or_else(|| input.error("missing module name"))?,
            id: id.ok_or_else(|| input.error("missing module id"))?,
            sha256: sha256.ok_or_else(|| input.error("missing sha256 function"))?,
            functions: functions.unwrap_or_default(),
            types: types.unwrap_or_default(),
            classes: classes.unwrap_or_default(),
            callbacks: callbacks.unwrap_or_default(),
            registry,
            activity,
            native_stack,
        })
    }
}

pub fn module(tokens: TokenStream) -> syn::Result<TokenStream> {
    let Module {
        fast,
        module,
        id,
        sha256,
        mut functions,
        types,
        mut classes,
        callbacks,
        registry,
        activity,
        native_stack,
    } = syn::parse2(tokens)?;
    functions.sort_by_key(|function| function.id.value());
    for pair in functions.windows(2) {
        if pair[0].id.value() == pair[1].id.value() {
            return Err(syn::Error::new_spanned(
                &pair[1].id,
                "duplicate stable function id",
            ));
        }
    }
    let type_count = types.len();
    let mut bindings = Vec::new();
    let mut direct = Vec::new();
    let mut assertions = Vec::new();
    let mut batch_selectors = Vec::new();
    let mut task_selectors = Vec::new();
    let mut stream_selectors = Vec::new();
    for (index, Function { path, id }) in functions.into_iter().enumerate() {
        let mut binding = path.clone();
        // Qualify local macro calls so they resolve through the re-export
        // even when the macro_rules! definition is in textual scope.
        let mut emitter = if path.get_ident().is_some() {
            syn::parse_quote!(super::#path)
        } else {
            path
        };
        let symbol = format_ident!("bffi_full1_direct_{index}");
        let index = index as u32;
        let last = binding
            .segments
            .last_mut()
            .ok_or_else(|| syn::Error::new_spanned(&symbol, "missing function"))?;
        let name = last.ident.clone();
        last.ident = format_ident!("bffi_full_{name}");
        if let Some(last) = emitter.segments.last_mut() {
            last.ident = format_ident!("__bffi_full_direct_{name}");
        }
        let mut batch_selector = emitter.clone();
        if let Some(last) = batch_selector.segments.last_mut() {
            last.ident = format_ident!("__bffi_full_batch_{name}");
        }
        batch_selectors.push(batch_selector);
        for (selectors, role) in [
            (&mut task_selectors, "task"),
            (&mut stream_selectors, "stream"),
        ] {
            let mut selector = emitter.clone();
            if let Some(last) = selector.segments.last_mut() {
                last.ident = format_ident!("__bffi_full_{role}_{name}");
            }
            selectors.push(selector);
        }
        bindings.push(quote!(#binding::BINDING));
        assertions.push(quote! {
            const _: () = assert!(sync::same_id(#binding::ID, #id),
                "bffi_module stable ID must match the bffi_export row");
        });
        if fast {
            let fast_symbol = format_ident!("bffi_fast1_direct_{index}");
            direct.push(
                quote!(#emitter!(fast #fast_symbol, #index, runtime, #binding::direct_body);),
            );
        }
        direct.push(quote!(#emitter!(#symbol, #index, runtime, #binding::direct_body);));
    }
    classes.sort_by_key(|class| class.id.value());
    let has_classes = !classes.is_empty();
    let mut tables = Vec::new();
    let mut class_bindings = Vec::new();
    let mut class_selectors = std::collections::BTreeMap::<&str, Vec<syn::Path>>::new();
    for Function { path, id } in classes {
        let mut binding = path.clone();
        let last = binding
            .segments
            .last_mut()
            .ok_or_else(|| syn::Error::new_spanned(&id, "missing class type"))?;
        let name = last.ident.clone();
        last.ident = format_ident!("bffi_full_class_{name}");
        for role in [
            "getter",
            "task",
            "stream",
            "exclusive",
            "clone",
            "shared",
            "pool",
        ] {
            let mut selector = path.clone();
            if let Some(last) = selector.segments.last_mut() {
                last.ident = format_ident!("__bffi_full_class_{role}_{name}");
            }
            match role {
                "task" => task_selectors.push(selector),
                "stream" => stream_selectors.push(selector),
                _ => class_selectors.entry(role).or_default().push(selector),
            }
        }
        if fast {
            tables.push(quote!(#binding::GETTERS));
        }
        class_bindings.push(quote!(#binding::CLASS));
        assertions.push(quote! {
            const _: () = assert!(sync::same_id(#binding::ID, #id), "bffi_module class ID must match the exported class");
        });
    }
    let mut instance_exports = Vec::new();
    if fast && has_classes {
        let chain = class_selectors
            .remove("getter")
            .unwrap_or_default()
            .into_iter()
            .rev()
            .fold(
                TokenStream::new(),
                |next, s| quote!(#s!(emit_scalar_get; #next);),
            );
        instance_exports.push(quote!{
            #[allow(unused_macros)]
            macro_rules! emit_scalar_get { () => {
                /// # Safety
                /// Reply must be initialized, exclusive, stable and writable for 4120 bytes.
                #[unsafe(no_mangle)]
                pub unsafe extern "C" fn bffi_fast1_get(owner:u64,index:u32,this:u64,reply:*mut u8,capacity:u32)->u32{
                    unsafe {sync::scalar_export(reply,capacity,||{
                        let Ok(runtime)=runtime() else{return 19;};
                        runtime.scalar_get(owner,index,this,reply)
                    })}
                }
                const _:unsafe extern "C" fn(u64,u32,u64,*mut u8,u32)->u32=bffi_fast1_get;
            };}
            #chain
        });
    }
    if has_classes {
        instance_exports.push(instance_export("release"));
    }
    for (feature, operations) in [
        ("clone", &["instance_clone"][..]),
        (
            "shared",
            &[
                "instance_retain",
                "instance_export",
                "instance_import",
                "instance_revoke_export",
                "instance_downgrade",
                "weak_upgrade",
                "weak_release",
            ][..],
        ),
        ("pool", &["pool_acquire", "pool_return"][..]),
        ("exclusive", &["exclusive_call"][..]),
    ] {
        let emitter = format_ident!("emit_full_{feature}");
        let Some(selectors) = class_selectors.remove(feature) else {
            continue;
        };
        let exports = operations.iter().map(|op| instance_export(op));
        let chain = selectors.into_iter().rev().fold(
            TokenStream::new(),
            |next, selector| quote!(#selector!(#emitter; #next);),
        );
        instance_exports.push(quote! {
            #[allow(unused_macros)]
            macro_rules! #emitter { () => { #(#exports)* }; }
            #chain
        });
    }
    let mut callback_exports = Vec::new();
    if !callbacks.is_empty() {
        callback_exports.extend(
            ["callback_invoke", "callback_revoke"]
                .into_iter()
                .map(callback_export),
        );
    }
    if callbacks.iter().any(|callback| callback.js) {
        callback_exports.extend(
            ["callback_bind", "callback_fail"]
                .into_iter()
                .map(callback_export),
        );
    }
    let callback_descriptors = callbacks.iter().map(|CallbackDecl { path, js }| {
        quote!({
            let row = #path();
            ::bffi::full::callbacks::declared_direction(&row, #js).map_err(str::to_owned)?;
            row
        })
    });
    let controls = ["pump", "close", "snapshot", "lost"]
        .into_iter()
        .chain(registry.then_some("registry"))
        .chain(activity.then_some("activity"));
    let controls: Vec<_> = controls
        .map(|op| {
            let symbol = format_ident!("bffi_full1_{op}");
            quote! {
                /// Run an owner control operation.
                ///
                /// # Safety
                /// Output slots must be aligned, writable and mutually disjoint for the call.
                #[unsafe(no_mangle)]
                pub unsafe extern "C" fn #symbol(owner: u64, out: *mut u64, err: *mut u64) -> u32 {
                    let Ok(runtime) = runtime() else { return 19; };
                    unsafe { runtime.owner_control(#op, owner, out, err) }
                }
            }
        })
        .collect();
    let batch = batch_selectors.into_iter().rev().fold(
        TokenStream::new(),
        |next, selector| quote!(#selector!(runtime; #next);),
    );
    let tasks = task_selectors.into_iter().rev().fold(
        TokenStream::new(),
        |next, selector| quote!(#selector!(emit_full_task; #next);),
    );
    let streams = stream_selectors.into_iter().rev().fold(
        TokenStream::new(),
        |next, selector| quote!(#selector!(emit_full_stream; #next);),
    );
    let task_controls = ["attach", "cancel", "discard"].into_iter().map(|op| {
        let symbol = format_ident!("bffi_full1_task_{op}");
        let (arg, notify, out, output) = match op {
            "attach" => (quote!(notify: u64,), quote!(notify), quote!(), quote!(::std::ptr::null_mut())),
            "cancel" => (quote!(), quote!(0), quote!(out: *mut u64,), quote!(out)),
            _ => (quote!(), quote!(0), quote!(), quote!(::std::ptr::null_mut())),
        };
        quote! {
            /// Control an asynchronous task.
            ///
            /// # Safety
            /// Output slots must be aligned, writable and mutually disjoint for the call.
            /// Any nonzero notify address must remain a valid owner-thread TaskNotify through retirement.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn #symbol(owner: u64, ticket: u64, #arg #out err: *mut u64) -> u32 {
                let Ok(runtime) = runtime() else { return 19; };
                unsafe { runtime.task_control(#op, owner, ticket, #notify, #output, err) }
            }
        }
    });
    let stream_controls = ["next", "wake", "drop"].into_iter().map(|op| {
        let symbol = format_ident!("bffi_full1_stream_{op}");
        let (arg, input, out, output) = match op {
            "next" => (quote!(max: u32,), quote!(u64::from(max)), quote!(out: *mut u64,), quote!(out)),
            "wake" => (quote!(notify: u64,), quote!(notify), quote!(), quote!(::std::ptr::null_mut())),
            _ => (quote!(), quote!(0), quote!(), quote!(::std::ptr::null_mut())),
        };
        quote! {
            /// Control a stream.
            ///
            /// # Safety
            /// Output slots must be aligned, writable and mutually disjoint for the call.
            /// Any nonzero wake address must remain a valid owner-thread StreamNotify through retirement.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn #symbol(owner: u64, ticket: u64, #arg #out err: *mut u64) -> u32 {
                let Ok(runtime) = runtime() else { return 19; };
                unsafe { runtime.stream_control(#op, owner, ticket, #input, #output, err) }
            }
        }
    });
    Ok(quote! {
        /// Full-1 descriptor emitter and native ABI entry points.
        pub mod module_def {
            use super::*;
            use ::bffi::full::{contract, error, schema, sync};
            use std::{io, path::Path, sync::OnceLock};

            #(#assertions)*

            static CLASSES: &[::bffi::full::instance::Class] = &[#(#class_bindings),*];
            static BINDINGS: &[sync::Binding] = &[#(#bindings),*];
            static RUNTIME: OnceLock<Result<sync::Runtime, String>> = OnceLock::new();

            pub(super) fn runtime() -> Result<&'static sync::Runtime, &'static str> {
                RUNTIME.get_or_init(|| {
                    let registrations: [Option<error::Registration>; #type_count] = [#(<#types as schema::Named>::family()),*];
                    let families = error::Families::from_entries(registrations.into_iter().flatten());
                    let artifact = contract::ModuleDescriptor {
                        module: #module.into(), module_id: #id.into(),
                        types: vec![#(<#types as schema::Named>::declaration()),*],
                        functions: BINDINGS.iter().map(|b| (b.descriptor)(&families)).collect(),
                        classes: CLASSES.iter().map(|class| (class.descriptor)(&families)).collect(),
                        callbacks: vec![#(#callback_descriptors),*],
                        registry: #registry, activity: #activity, native_stack: #native_stack,
                    }.profile_artifact(#sha256,#fast).map_err(|error| error.to_string())?;
                    contract::require_features(&artifact).map_err(|error| error.to_string())?;
                    sync::Runtime::aggregate_profile(artifact, BINDINGS, CLASSES, families, None,&[#(#tables),*]).map_err(str::to_owned)
                }).as_ref().map_err(String::as_str)
            }

            #[doc(hidden)]
            pub fn sync_counters() -> Result<&'static sync::Counters, &'static str> {
                runtime().map(|runtime| runtime.counters.as_ref())
            }

            /// Write the canonical descriptor used by the native runtime.
            pub fn emit(path: impl AsRef<Path>) -> io::Result<()> {
                let runtime = runtime().map_err(io::Error::other)?;
                std::fs::write(path, runtime.artifact().source())
            }

            /// Copy the 64-byte full-1 contract probe.
            ///
            /// # Safety
            /// For capacity at least 64, a non-null output must be writable for 64 bytes
            /// and must not overlap the runtime probe.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn bffi_contract_probe_v2(out: *mut u8, capacity: u32) -> u32 {
                if capacity < 64 { return 10; }
                if out.is_null() { return 9; }
                sync::guard_export(||{
                    let Ok(runtime) = runtime() else { return 19; };
                    unsafe { std::ptr::copy_nonoverlapping(runtime.artifact().probe().as_ptr(), out, 64); }
                    0
                })
            }

            /// Open a full-1 owner on the calling thread.
            ///
            /// # Safety
            /// Output slots must be aligned, writable and mutually disjoint for the call.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn bffi_full1_open(limit: u32, out: *mut u64, err: *mut u64) -> u32 {
                let Ok(runtime) = runtime() else { return 19; };
                unsafe { runtime.open(limit, out, err) }
            }

            /// Dispatch a framed call on the owner thread.
            ///
            /// # Safety
            /// The input must remain readable and immutable for `len` bytes throughout the call.
            /// Output slots must be aligned, writable and disjoint from each other and the input.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn bffi_full1_call(owner: u64, index: u32, this: u64,
                input: *const u8, len: u64, out: *mut u64, err: *mut u64) -> u32
            {
                let Ok(runtime) = runtime() else { return 19; };
                unsafe { runtime.call(owner, index, this, input, len, out, err) }
            }

            /// Read the length of a live buffer.
            ///
            /// # Safety
            /// `out` must point to an aligned, writable u64 for the call.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn bffi_full1_buffer_length(owner: u64, ticket: u64, out: *mut u64) -> u32 {
                let Ok(runtime) = runtime() else { return 19; };
                unsafe { runtime.buffer_length(owner, ticket, out) }
            }

            /// Copy a buffer and release its ticket.
            ///
            /// # Safety
            /// For a fitting nonempty buffer, `dst` must be writable for the buffer length
            /// and must not overlap the source.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn bffi_full1_buffer_copy_release(owner: u64, ticket: u64, dst: *mut u8, cap: u64) -> u32 {
                let Ok(runtime) = runtime() else { return 19; };
                unsafe { runtime.buffer_copy_release(owner, ticket, dst, cap) }
            }

            /// Release a buffer without copying it.
            #[unsafe(no_mangle)]
            pub extern "C" fn bffi_full1_buffer_free(owner: u64, ticket: u64) -> u32 {
                let Ok(runtime) = runtime() else { return 19; };
                runtime.buffer_free(owner, ticket)
            }

            #(#controls)*
            #(#direct)*
            #(#instance_exports)*
            #(#callback_exports)*
            #batch
            #[allow(unused_macros)]
            macro_rules! emit_full_task { () => { #(#task_controls)* }; }
            #[allow(unused_macros)]
            macro_rules! emit_full_stream { () => { #(#stream_controls)* }; }
            #tasks
            #streams
        }
    })
}

fn instance_export(operation: &str) -> TokenStream {
    let symbol = format_ident!("bffi_full1_{operation}");
    if operation == "exclusive_call" {
        return quote! {
            /// Dispatch an exclusive instance call.
            ///
            /// # Safety
            /// The input must remain readable and immutable for `len` bytes throughout the call.
            /// Output slots must be aligned, writable and disjoint from each other and the input.
            /// The admission slot must initially contain zero.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn #symbol(owner: u64, index: u32, this: u64, frame: *const u8, len: u64,
                admitted: *mut u32, out: *mut u64, err: *mut u64) -> u32
            {
                let Ok(runtime) = runtime() else { return 19; };
                unsafe { runtime.exclusive_call(owner, index, this, frame, len, admitted, out, err) }
            }
        };
    }
    let (args, raw, target, mode, out, output) = match operation {
        "release" | "weak_release" | "pool_return" | "instance_revoke_export" => (
            quote!(ticket: u64,),
            quote!(ticket),
            quote!(0),
            quote!(0),
            quote!(),
            quote!(::std::ptr::null_mut()),
        ),
        "instance_export" => (
            quote!(ticket: u64, target: u64, mode: u32,),
            quote!(ticket),
            quote!(target),
            quote!(mode),
            quote!(out: *mut u64,),
            quote!(out),
        ),
        "pool_acquire" => (
            quote!(index: u32,),
            quote!(0),
            quote!(0),
            quote!(index),
            quote!(out: *mut u64,),
            quote!(out),
        ),
        _ => (
            quote!(ticket: u64,),
            quote!(ticket),
            quote!(0),
            quote!(0),
            quote!(out: *mut u64,),
            quote!(out),
        ),
    };
    quote! {
        /// Run an instance control operation.
        ///
        /// # Safety
        /// Output slots must be aligned, writable and mutually disjoint for the call.
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn #symbol(owner: u64, #args #out err: *mut u64) -> u32 {
            let Ok(runtime) = runtime() else { return 19; };
            unsafe { runtime.instance_control(#operation, owner, #raw, #target, #mode, #output, err) }
        }
    }
}

fn callback_export(operation: &str) -> TokenStream {
    let symbol = format_ident!("bffi_full1_{operation}");
    if operation == "callback_fail" {
        return quote! {
            /// Report a callback failure.
            ///
            /// # Safety
            /// The frame must remain readable and immutable for `len` bytes throughout the call.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn #symbol(owner: u64, ticket: u64, frame: *const u8, len: u64) -> u32 {
                let Ok(runtime) = runtime() else { return 19; };
                unsafe { runtime.callback_fail(owner, ticket, frame, len) }
            }
        };
    }
    let null = quote!(::std::ptr::null());
    let out = quote!(out: *mut u64,);
    let (args, ticket, frame, len, slots, output) = match operation {
        "callback_bind" => (
            quote!(index: u32, trampoline: u64,),
            quote!(u64::from(index)),
            null,
            quote!(trampoline),
            out,
            quote!(out),
        ),
        "callback_invoke" => (
            quote!(ticket: u64, frame: *const u8, len: u64,),
            quote!(ticket),
            quote!(frame),
            quote!(len),
            out,
            quote!(out),
        ),
        _ => (
            quote!(ticket: u64,),
            quote!(ticket),
            null,
            quote!(0),
            quote!(),
            quote!(::std::ptr::null_mut()),
        ),
    };
    quote! {
        /// Run a callback control operation.
        ///
        /// # Safety
        /// Output slots must be aligned, writable and mutually disjoint for the call.
        /// An input frame must remain readable, immutable and disjoint from the slots
        /// for its declared length. A bound trampoline must match the declared ABI
        /// and remain callable for the owner lifetime.
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn #symbol(owner: u64, #args #slots err: *mut u64) -> u32 {
            let Ok(runtime) = runtime() else { return 19; };
            unsafe { runtime.callback_control(#operation, owner, #ticket, #frame, #len, #output, err) }
        }
    }
}
