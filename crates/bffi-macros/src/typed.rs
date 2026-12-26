//! The same classified model drives both extern signatures and the binding descriptor.
use crate::{
    model::FnModel,
    support::{
        codegen,
        kind::{BufferTy, PrimTy, RetKind as R, ShimKind as K},
    },
};
use proc_macro2::TokenStream;
use quote::{format_ident, quote};

pub(crate) fn split(t: &syn::Type) -> syn::Result<(&syn::Type, &syn::Type)> {
    use crate::support::classify::{generic_args, path_ident};
    if matches!(path_ident(t),Some((n,true)) if n=="Result")
        && let [ok, err] = generic_args(t).as_slice()
    {
        return Ok((*ok, *err));
    }
    Err(syn::Error::new_spanned(
        t,
        "expected explicit Result<T, Family>",
    ))
}
fn family(t: &syn::Type) -> TokenStream {
    quote!(Some(<#t as ::bffi::v2::Family>::DEF))
}
pub fn function(attr: TokenStream, input: TokenStream, mode: &str) -> syn::Result<TokenStream> {
    let mut f = syn::parse2::<syn::ItemFn>(input.clone())?;
    let mut failure = quote!(None);
    let mut item = quote!(None);
    let task = mode == "task";
    let delivery = mode != "sync";
    let stage = if task { "async.attach" } else { "sync.call" };
    if let syn::ReturnType::Type(_, t) = &f.sig.output {
        if matches!(mode, "stream" | "push") {
            let (inner, producer) = split(crate::stream_fn::parse_impl_iterator(t)?)?;
            failure = family(producer);
            item = family(split(inner)?.1);
            f.sig.output = syn::parse_quote!(->#inner);
        } else if task || split(t).is_ok() {
            failure = family(split(t)?.1)
        }
    } else if delivery {
        return Err(syn::Error::new_spanned(f.sig, "missing typed result"));
    }
    let mut model = if task {
        let a = crate::async_fn::AsyncFnModel::parse(&TokenStream::new(), input.clone())?;
        FnModel {
            ident: a.ident,
            docs: a.docs,
            paths: a.paths,
            evidence: a.evidence,
            ret: a.ret,
            params: a
                .params
                .into_iter()
                .map(|(name, k)| crate::model::FnParam {
                    name,
                    kind: crate::async_fn::abi_kind(k),
                })
                .collect(),
        }
    } else {
        FnModel::parse(&TokenStream::new(), quote!(#f))?
    };
    let mut unwrap = quote!();
    if let R::Result(inner) = model.ret {
        model.ret = *inner;
        unwrap = quote!(let value=value.map_err(|e|::bffi::v2::application(e,"sync.call"))?;);
    } else if delivery {
        return Err(syn::Error::new_spanned(f.sig, "expected typed Result"));
    }
    if matches!(mode, "stream" | "push")
        && !matches!(
            model.ret,
            R::Prim(_) | R::BigInt(_) | R::Buffer(_) | R::Record(_)
        )
    {
        return Err(syn::Error::new_spanned(
            f.sig,
            "unsupported typed stream item",
        ));
    }
    let name = &model.ident;
    let id = if attr.is_empty() {
        name.to_string()
    } else {
        syn::parse2::<syn::LitStr>(attr)?.value()
    };
    let meta = crate::meta::expand(&model);
    let inner = format_ident!("bffi_meta_{name}");
    let module = format_ident!("bffi_typed_{name}");
    let mut slots = Vec::new();
    let mut args = Vec::new();
    for (i, p) in model.params.iter().enumerate() {
        let a = format_ident!("a{i}");
        let ptr = format_ident!("a{i}_ptr");
        let len = format_ident!("a{i}_len");
        let flag = format_ident!("a{i}_flag");
        let val = format_ident!("a{i}_val");
        let path = format!("$.params.{}", p.name);
        slots.push(codegen::shim_param(&a.to_string(), p.kind.clone(), i));
        let (k, opt) = match &p.kind {
            K::Opt(k) => (k.as_ref(), true),
            other => (other, false),
        };
        let absent = match k {
            K::Str | K::Record(_) | K::Seq(_) => quote!(#ptr.is_null()),
            _ => quote!(#flag==0),
        };
        let v = match k {
            K::Prim(PrimTy::Bool) if opt => {
                quote!(match #val{0.0=>false,1.0=>true,_=>return Err(codec::invalid())})
            }
            K::Prim(t) if opt => {
                let ty = codegen::prim_ty(*t);
                match t {
                    PrimTy::F32 | PrimTy::F64 => quote!(#val as #ty),
                    _ => {
                        quote!({let x=#val as #ty;if f64::from(x)!=#val{return Err(codec::invalid())} x})
                    }
                }
            }
            K::BigInt(_) if opt => quote!(#val),
            K::Prim(_) | K::BigInt(_) => quote!(#a),
            K::Str => quote!(unsafe { budget.text(&_scope, #ptr, #path)? }),
            K::BufferView => quote!(unsafe { budget.slice(&_scope, #ptr, #len, #path)? }),
            K::Record(_) | K::Seq(_) => {
                quote!({
                    let bytes = unsafe { budget.slice(&_scope, #ptr, #len, #path)? };
                    budget.decode(bytes, #path)?
                })
            }
            K::Opt(_) => return Err(syn::Error::new_spanned(name, "nested option")),
        };
        let v = if task && matches!(k, K::Str | K::BufferView) {
            quote!((#v).to_owned())
        } else {
            v
        };
        // Text and typed readers account for their own root. Absent values
        // still consume one logical node.
        let charged_by_reader = matches!(k, K::Record(_) | K::Seq(_) | K::Str);
        let node = if charged_by_reader {
            quote!()
        } else {
            quote!(budget.node(#path)?;)
        };
        args.push(if opt {
            let missing = if charged_by_reader {
                quote!(budget.node(#path)?;)
            } else {
                quote!()
            };
            quote!({#node if #absent{#missing None}else{Some(#v)}})
        } else {
            quote!({#node #v})
        });
    }
    if delivery {
        slots.push(quote!(__ret:*mut u64));
    } else {
        slots.extend(codegen::out_param(&model.ret));
    }
    let result = match model.ret {
        R::Unit | R::Prim(_) | R::BigInt(_) => quote!(Ok(value)),
        R::Buffer(BufferTy::String) => quote!(codec::raw(value.into_bytes())),
        R::Buffer(BufferTy::ByteVec) => quote!(codec::raw(value)),
        R::Nullable(BufferTy::String) => {
            quote!(value.map_or(Ok(0), |s| codec::raw(s.into_bytes())))
        }
        R::Nullable(BufferTy::ByteVec) => quote!(value.map_or(Ok(0), codec::raw)),
        R::Record(_) | R::Seq(_) => quote!(codec::encode(value)),
        R::NullableRecord(_) | R::NullableSeq(_) => quote!(value.map_or(Ok(0), codec::encode)),
        _ => {
            return Err(syn::Error::new_spanned(
                name,
                "unsupported typed sync return",
            ));
        }
    };
    let out = if delivery || codegen::has_out(&model.ret) {
        quote!(__ret)
    } else {
        quote!(&mut ())
    };
    let wrappers = [false, true].map(|owned| {
        if mode == "push" && !owned {
            return quote!();
        }
        let credit = if owned {
            quote!(Some(_credit))
        } else {
            quote!(None)
        };
        let result = match mode {
            "task" => quote!(::bffi::v2::typed_task(value,#credit)),
            "stream" => quote!(::bffi::v2::typed_pull(value,#credit)),
            "push" => quote!(::bffi::v2::typed_push(value,#credit)),
            _ => quote!(#unwrap #result),
        };
        let (shim, symbol, prefix, admit) = if owned {
            (
                format_ident!("owned"),
                format!("bffi_owner1_call_{mode}_{name}"),
                quote!(owner:u64,),
                quote!(let _credit=::bffi::v2::owner::admit(owner,#stage)?;),
            )
        } else {
            (
                format_ident!("direct"),
                format!("bffi_v2_{mode}_{name}"),
                quote!(),
                quote!(),
            )
        };
        quote! {
            #[unsafe(export_name = #symbol)]
            unsafe extern "C" fn #shim(#prefix #(#slots,)* err: *mut u64) -> u32 {
                let op = || {
                    #admit
                    // Tie any borrowed C input to this call even with an explicit Rust lifetime.
                    let _scope = ();
                    #[allow(unused_mut, unused_variables)]
                    let mut budget = codec::Budget::at(#stage);
                    let value = super::#name(#(#args),*);
                    #result
                };
                // SAFETY: the host keeps input regions live and output slots writable and disjoint.
                unsafe { ::bffi::v2::call(#out, err, #stage, op) }
            }
        }
    });
    Ok(quote! {
        #input
        #[doc(hidden)]
        pub mod #module {
            #[allow(unused_imports)]
            use super::*;
            use ::bffi::v2::codec;
            #meta
            pub const BINDING: ::bffi::v2::Binding = ::bffi::v2::Binding{id:#id,function:#inner::V2,mode:#mode,failure:#failure,item:#item};
            #(#wrappers)*
        }
    })
}

pub fn derive(input: syn::DeriveInput) -> syn::Result<TokenStream> {
    let name = input.ident;
    let (is_enum, rows) = match input.data {
        syn::Data::Struct(v) => (false, vec![(None, v.fields)]),
        syn::Data::Enum(e) => (
            true,
            e.variants
                .into_iter()
                .map(|v| (Some(v.ident), v.fields))
                .collect(),
        ),
        _ => return Err(syn::Error::new_spanned(name, "expected record or enum")),
    };
    let tagged = is_enum && rows.iter().any(|(_, f)| !f.is_empty());
    let container = !is_enum || tagged;
    let mut reads = Vec::new();
    let mut writes = Vec::new();
    for (variant, fields) in rows {
        let tag = variant
            .as_ref()
            .map_or_else(String::new, ToString::to_string);
        let ctor = variant.map_or_else(|| quote!(Self), |v| quote!(Self::#v));
        let n = fields.len() + usize::from(tagged);
        let mut keys = Vec::new();
        let mut paths = Vec::new();
        let mut vars = Vec::new();
        for (i, f) in fields.iter().enumerate() {
            let key = f
                .ident
                .clone()
                .map_or_else(|| syn::Member::Unnamed(i.into()), syn::Member::Named);
            let path = f
                .ident
                .as_ref()
                .map_or_else(|| format!("_{i}"), ToString::to_string);
            paths.push(quote!(&format!("{p}.{}",#path)));
            keys.push(key);
            vars.push(format_ident!("v{i}"));
        }
        let check = if container {
            quote!(if count!=#n{return Err(codec::invalid())})
        } else {
            quote!()
        };
        let head = if container {
            quote!(w.record(#n,p)?;)
        } else {
            quote!()
        };
        let tag_write = if is_enum {
            quote!(w.text(#tag,p)?;)
        } else {
            quote!()
        };
        reads.push(quote!(#tag=>{#check #ctor{#(#keys:codec::Typed::read(r,#paths)?),*}}));
        writes.push(quote!(#ctor{#(#keys:#vars),*}=>{#head #tag_write #(codec::Typed::write(#vars,w,#paths)?;)*}));
    }
    let count = if container {
        quote!(let count=r.record(p)?;)
    } else {
        quote!()
    };
    let tag = if is_enum {
        quote!(<String as codec::Typed>::read(r, p)?)
    } else {
        quote!(String::new())
    };
    let end_r = container.then(|| quote!(r.leave();));
    let end_w = container.then(|| quote!(w.leave();));
    Ok(quote! {
        const _: () = {
            use ::bffi::v2::codec;
            impl codec::Element for #name {}
            impl codec::Typed for #name {
                fn read(r: &mut codec::Reader<'_, '_>, p: &str) -> codec::Checked<Self> {
                    #count
                    let value = match #tag.as_str() {
                        #(#reads,)*
                        _ => return Err(codec::invalid()),
                    };
                    #end_r
                    Ok(value)
                }
                fn write(&self, w: &mut codec::Writer, p: &str) -> codec::Checked<()> {
                    match self { #(#writes),* }
                    #end_w
                    Ok(())
                }
            }
        };
    })
}
