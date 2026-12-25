//! Capture validated syntax while the exact sequence and field widths still exist.
use super::{abi, classify};
use proc_macro2::TokenStream;
use quote::quote;
use syn::Type;

fn wire(ty: &Type, dts: &TokenStream, owned_return: bool) -> TokenStream {
    let w = quote!(#dts::v2::Wire);
    match ty {
        Type::Paren(p) => return wire(&p.elem, dts, owned_return),
        Type::Tuple(t) if t.elems.is_empty() => return quote!(#w::Unit),
        Type::Reference(r) if classify::is_str_type(&r.elem) => return quote!(#w::Utf8),
        Type::Reference(r) if matches!(&*r.elem,Type::Slice(s) if classify::is_u8(&s.elem)) => {
            return quote!(#w::Bytes);
        }
        _ => {}
    }
    if let Some((name, generic)) = classify::path_ident(ty) {
        if !generic {
            if let Some(kind) = classify::path_kind(ty) {
                let v = match kind {
                    classify::PathKind::Prim(prim) => abi::prim_variant(prim),
                    classify::PathKind::BigInt(big) => abi::bigint_variant(big),
                };
                return quote!(#w::Scalar(#dts::AbiPrim::#v));
            }
            if name == "String" {
                return quote!(#w::Utf8);
            }
            if owned_return && name == "CopiedBuf" {
                return quote!(#w::Bytes);
            }
        } else if let [inner] = classify::generic_args(ty).as_slice() {
            let item = wire(inner, dts, owned_return);
            match name.as_str() {
                "Vec" if classify::is_u8(inner) => return quote!(#w::Bytes),
                "Vec" => return quote!(#w::Seq(&#item)),
                "Option" => return quote!(#w::Option(&#item)),
                _ => return quote!(#w::Unknown),
            }
        }
    }
    // Like sequence and stream descriptors, keep the public Rust name.
    // Do not require new associated constants from custom BffiWire impls.
    if let Type::Path(p) = ty
        && let Some(last) = p.path.segments.last()
        && last.arguments.is_none()
    {
        let name = last.ident.to_string();
        return quote!(#w::Ref(#name));
    }
    quote!(#w::Unknown)
}

pub(crate) fn field(ty: &Type) -> TokenStream {
    wire(ty, &quote!(::bffi::dts), false)
}

pub(crate) fn variants(data: &syn::DataEnum) -> TokenStream {
    let lists = data.variants.iter().map(|v| {
        let fields = v.fields.iter().map(|f| field(&f.ty));
        quote!(&[#(#fields),*])
    });
    quote!(&[#(#lists),*])
}

pub(crate) fn signature(
    sig: &syn::Signature,
    dts: &TokenStream,
    stream: Option<(&Type, bool)>,
    constructor: bool,
) -> TokenStream {
    let params = sig
        .inputs
        .iter()
        .skip(usize::from(matches!(stream, Some((_, true)))))
        .filter_map(|arg| match arg {
            syn::FnArg::Typed(t) => Some(wire(&t.ty, dts, false)),
            _ => None,
        });
    let mut result = stream.map(|(ty, _)| ty).or(match &sig.output {
        syn::ReturnType::Default => None,
        syn::ReturnType::Type(_, ty) => Some(ty),
    });
    while let Some(Type::Paren(p)) = result {
        result = Some(&p.elem);
    }
    let mut fallible = false;
    if let Some(ty) = result
        && classify::path_ident(ty).is_some_and(|(name, _)| name == "Result")
        && let [ok, _] = classify::generic_args(ty).as_slice()
    {
        result = Some(*ok);
        fallible = true;
    }
    let success = if constructor {
        quote!(#dts::v2::Wire::Scalar(#dts::AbiPrim::U64))
    } else {
        result.map_or_else(
            || quote!(#dts::v2::Wire::Unit),
            |ty| wire(ty, dts, stream.is_none()),
        )
    };
    quote! {
        #dts::v2::Signature {
            params: &[#(#params),*],
            result: #success,
            fallible: #fallible,
        }
    }
}
