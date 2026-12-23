//! Opt-in scalar projection of the validated class model.
use super::{
    meta,
    model::{ClassModel, FieldTy, ImplModel, MethodParam},
};
use crate::support::{
    codegen,
    kind::{RetKind as R, ShimKind as K},
};
use proc_macro2::TokenStream;
use quote::{format_ident, quote};

pub(super) fn getter(class: &str, field: &str) -> String {
    format!("bffi_owner1_get_{class}_{field}")
}
pub(super) fn destructor(class: &str) -> String {
    format!("bffi_owner1_release_{class}")
}
pub(super) fn constructor(class: &str, callback: bool) -> String {
    if callback {
        return format!("bffi_owner1_bind_{class}");
    }
    format!("bffi_owner1_new_{class}")
}
pub(super) fn method(class: &str, name: &syn::Ident, task: bool) -> String {
    if task {
        return format!("bffi_owner1_task_{class}_{name}");
    }
    format!("bffi_owner1_method_{class}_{name}")
}
fn shim(
    symbol: String,
    slots: Vec<TokenStream>,
    result: Option<TokenStream>,
    body: TokenStream,
    stage: Option<&str>,
) -> TokenStream {
    let name = format_ident!("{symbol}");
    let out = if result.is_some() {
        quote!(__ret)
    } else {
        quote!(&mut ())
    };
    let admit = stage.map(|s| quote!(let _credit=::bffi::v2::owner::admit(owner,#s)?;));
    let stage = stage.unwrap_or("sync.call");
    quote! {
        #[unsafe(no_mangle)]
        unsafe extern "C" fn #name(owner: u64, #(#slots,)* #result err: *mut u64) -> u32 {
            let op = || { #admit #body };
            // SAFETY: the owner ABI requires aligned, writable, disjoint slots.
            unsafe { ::bffi::v2::call(#out, err, #stage, op) }
        }
    }
}
fn output(ret: &R) -> Option<TokenStream> {
    codegen::out_param(ret)
        .into_iter()
        .next()
        .map(|slot| quote!(#slot,))
}
pub(crate) fn structure(attrs: TokenStream, item: TokenStream) -> syn::Result<TokenStream> {
    let model = ClassModel::parse(&attrs, item.clone())?;
    let info = meta::class_meta(&model, true);
    let ty = &model.ident;
    let base = &model.js_name;
    let getters = model.fields.iter().map(|f| {
        let name = format_ident!("{}", f.name);
        let ret = match f.ty {
            FieldTy::Prim(t) => R::Prim(t),
            FieldTy::BigInt(t) => R::BigInt(t),
        };
        shim(
            getter(base, &f.name),
            vec![quote!(ticket:u64)],
            output(&ret),
            quote!(::bffi::v2::instance::with::<#ty,_>(owner,ticket,|value|value.#name)),
            Some("sync.call"),
        )
    });
    let release = shim(
        destructor(base),
        vec![quote!(ticket:u64)],
        None,
        quote!(::bffi::v2::instance::release::<#ty>(owner,ticket)),
        None,
    );
    Ok(quote!(#item #info #release #(#getters)*))
}
fn params(
    params: &[MethodParam],
    name: &syn::Ident,
) -> syn::Result<(Vec<TokenStream>, Vec<syn::Ident>)> {
    if params.len() > 16
        || params
            .iter()
            .any(|p| !matches!(p.kind, K::Prim(_) | K::BigInt(_)))
    {
        return Err(syn::Error::new_spanned(
            name,
            "expected at most 16 scalar arguments",
        ));
    }
    Ok(params
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let a = format_ident!("a{i}");
            (codegen::shim_param(&a.to_string(), p.kind.clone(), i), a)
        })
        .unzip())
}
pub(crate) fn implementation(attrs: TokenStream, item: TokenStream) -> syn::Result<TokenStream> {
    let flag = attrs.to_string();
    let callback = flag == "callback";
    let owned = flag == "async_owned";
    let model = ImplModel::with_tasks(
        &if owned || callback {
            TokenStream::new()
        } else {
            attrs
        },
        item.clone(),
        owned,
    )?;
    if callback
        && !matches!(model.methods.as_slice(),[m] if m.ident=="invoke" && m.family.is_some())
    {
        return Err(syn::Error::new_spanned(
            &model.type_ident,
            "callback requires exactly one synchronous invoke(&self, ...) -> Result<T, Family>",
        ));
    }
    if owned && !model.methods.iter().any(|m| m.task) {
        return Err(syn::Error::new_spanned(
            &model.type_ident,
            "async_owned requires an async method",
        ));
    }
    let fields = format_ident!("bffi_typed_meta_{}", model.js_name);
    let private_fields = callback.then(|| {
        quote!(
            const _: () = assert!(#fields::FIELDS.is_empty(),"callback fields must be private");
        )
    });

    let info = meta::impl_meta(&model, true, callback);
    let ty = &model.type_ident;
    let base = &model.js_name;
    let new = &model.constructor.ident;
    let (slots, args) = params(&model.constructor.params, new)?;
    let insert = if owned {
        quote!(::bffi::v2::instance::insert_shared)
    } else {
        quote!(::bffi::v2::instance::insert)
    };
    let ctor = shim(
        constructor(base, callback),
        slots,
        Some(quote!(__ret:*mut u64,)),
        quote!(#insert(owner,#ty::#new(#(#args),*))),
        Some("sync.call"),
    );
    let mut methods = Vec::new();
    let mut families = Vec::new();
    for m in &model.methods {
        let name = &m.ident;
        let (mut slots, args) = params(&m.params, name)?;
        slots.insert(0, quote!(ticket:u64));
        let (ret, tail) = if let R::Result(ret) = &m.ret {
            let err = m.family.as_ref().ok_or_else(|| {
                syn::Error::new_spanned(name, "expected explicit Result<T, Family>")
            })?;
            families.push(quote!(Some(<#err as ::bffi::v2::Family>::DEF)));
            (
                ret.as_ref(),
                quote!(value.map_err(|e| ::bffi::v2::application(e, "sync.call"))),
            )
        } else {
            families.push(quote!(None));
            (&m.ret, quote!(Ok(value)))
        };
        if !matches!(ret, R::Unit | R::Prim(_) | R::BigInt(_))
            || matches!(
                name.to_string().as_str(),
                "release" | "constructor" | "then" | "__proto__"
            )
        {
            return Err(syn::Error::new_spanned(
                name,
                "reserved name or unsupported class result",
            ));
        }
        if m.task {
            if m.family.is_none() || !matches!(ret, R::Prim(_) | R::BigInt(_)) {
                return Err(syn::Error::new_spanned(
                    name,
                    "async class method requires Result<scalar, Family>",
                ));
            }
            methods.push(shim(
                method(base, name, true),
                slots,
                Some(quote!(__ret:*mut u64,)),
                quote! {
                    // Resolve on the owner thread. Only the strong reference
                    // and copied scalar arguments may enter the supervisor.
                    let instance = ::bffi::v2::instance::for_task::<#ty>(owner, ticket)?;
                    ::bffi::v2::typed_task(async move { instance.#name(#(#args),*).await }, Some(_credit))
                },
                Some("async.attach"),
            ));
            continue;
        }
        methods.push(shim(
            method(base, name, false),
            slots,
            output(ret),
            quote! {
                let value = ::bffi::v2::instance::with::<#ty,_>(owner,ticket,|instance|instance.#name(#(#args),*))?;
                #tail
            },
            Some("sync.call"),
        ));
    }
    let module = format_ident!("bffi_typed_meta_{base}_impl");
    Ok(quote! {
        #item #info #private_fields #ctor #(#methods)*
        impl #ty {
            #[doc(hidden)]
            pub const BFFI_CLASS_V2: ::bffi::v2::ClassBinding = (#module::V2, &[#(#families),*]);
        }
    })
}
