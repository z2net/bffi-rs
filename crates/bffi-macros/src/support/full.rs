//! Rust source evidence for the full-1 profile.
use proc_macro2::TokenStream;
use quote::{quote, quote_spanned};
use syn::{Type, spanned::Spanned};

use super::classify::generic_args;

pub fn name(ty: &Type) -> Option<String> {
    let Type::Path(path) = ty else {
        return None;
    };
    if path.qself.is_some() {
        return None;
    }
    path.path
        .segments
        .last()
        .map(|segment| segment.ident.to_string())
}

pub fn scalar(ty: &Type) -> Option<String> {
    let name = name(ty)?;
    matches!(
        name.as_str(),
        "bool" | "i8" | "i16" | "i32" | "i64" | "u8" | "u16" | "u32" | "u64" | "f32" | "f64"
    )
    .then_some(name)
}

pub fn direct(ty: &Type) -> bool {
    scalar(ty).is_some_and(|name| matches!(name.as_str(), "bool" | "i32" | "u32" | "i64" | "u64"))
}

pub fn unit(ty: &Type) -> bool {
    matches!(ty, Type::Tuple(tuple) if tuple.elems.is_empty())
}

pub fn nonzero(ty: &Type) -> Option<String> {
    let name = name(ty)?;
    let integer = name.strip_prefix("NonZero")?.to_ascii_lowercase();
    matches!(
        integer.as_str(),
        "i8" | "i16" | "i32" | "i64" | "u8" | "u16" | "u32" | "u64"
    )
    .then_some(integer)
}

pub fn bytes(ty: &Type) -> bool {
    matches!(ty, Type::Slice(slice) if scalar(&slice.elem).as_deref() == Some("u8"))
}

pub fn descriptor(ty: &Type, depth: usize) -> syn::Result<TokenStream> {
    let invalid = || syn::Error::new_spanned(ty, "unsupported full-1 value type");
    if depth >= 64 {
        return Err(invalid());
    }
    let descend = |ty| descriptor(ty, depth + 1);
    if let Some(repr) = scalar(ty) {
        let primitive = quote::format_ident!("{repr}");
        return Ok(quote_spanned!(ty.span()=> {
            let _: fn(#ty) -> ::core::primitive::#primitive = |value| value;
            schema::repr("scalar", #repr)
        }));
    }
    if let Some(repr) = nonzero(ty) {
        let name = name(ty).ok_or_else(invalid)?;
        let nonzero = quote::format_ident!("{name}");
        return Ok(quote_spanned!(ty.span()=> {
            let _: fn(#ty) -> ::core::num::#nonzero = |value| value;
            schema::repr("nonzero", #repr)
        }));
    }
    match ty {
        Type::Array(array) => {
            let item = descend(&array.elem)?;
            let n = &array.len;
            Ok(quote_spanned!(ty.span()=> schema::fixed(#item, { const N: usize = #n; N })))
        }
        Type::Tuple(tuple) if tuple.elems.is_empty() => Ok(quote!(schema::kind("unit"))),
        Type::Tuple(tuple) if tuple.elems.len() <= 32 => {
            let items = tuple
                .elems
                .iter()
                .map(descend)
                .collect::<syn::Result<Vec<_>>>()?;
            Ok(quote!(schema::object([
                ("kind", schema::text("tuple")),
                ("items", schema::array(vec![#(#items),*]))
            ])))
        }
        Type::Slice(_) if bytes(ty) => Ok(quote!(schema::kind("bytes"))),
        Type::Path(_) => {
            let name = name(ty).ok_or_else(invalid)?;
            let args = generic_args(ty);
            match (name.as_str(), args.as_slice()) {
                ("String" | "str", []) => Ok(quote!(schema::kind("utf8"))),
                ("CopiedBuf", []) => Ok(quote!(schema::kind("bytes"))),
                ("Duration", []) => Ok(quote!(schema::kind("duration"))),
                ("Vec", [item]) if scalar(item).as_deref() == Some("u8") => {
                    Ok(quote!(schema::kind("bytes")))
                }
                ("Vec" | "Option" | "HashSet", [item]) => {
                    let kind = match name.as_str() {
                        "Vec" => "seq",
                        "Option" => "option",
                        _ => "set",
                    };
                    if kind == "option" && self::name(item).as_deref() == Some("Option") {
                        return Err(invalid());
                    }
                    let item = descend(item)?;
                    Ok(quote!(schema::item(#kind, #item)))
                }
                ("HashMap", [key, value]) => {
                    let key = descend(key)?;
                    let value = descend(value)?;
                    Ok(
                        quote!(schema::object([("kind", schema::text("map")), ("key", #key), ("value", #value)])),
                    )
                }
                (
                    "usize" | "isize" | "u128" | "i128" | "Rc" | "Pin" | "Cow" | "Mutex" | "RwLock",
                    _,
                ) => Err(invalid()),
                (_, []) if matches!(ty, Type::Path(path) if path.path.segments.iter().all(|segment| segment.arguments.is_none())) => {
                    Ok(quote_spanned!(ty.span()=> schema::reference(<#ty as schema::Named>::ID)))
                }
                _ => Err(invalid()),
            }
        }
        _ => Err(invalid()),
    }
}

pub fn field(name: &str, ty: &Type) -> syn::Result<TokenStream> {
    let descriptor = descriptor(ty, 0)?;
    Ok(quote!(schema::field(#name, #descriptor)))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DeriveProfile {
    Auto,
    Full,
    Compat,
}

pub fn derive_profile(attrs: &[syn::Attribute]) -> syn::Result<DeriveProfile> {
    let mut profile = DeriveProfile::Auto;
    for attr in attrs
        .iter()
        .filter(|attr| attr.path().is_ident("bffi_full"))
    {
        if profile != DeriveProfile::Auto {
            return Err(syn::Error::new_spanned(attr, "duplicate bffi_full"));
        }
        profile = if matches!(attr.meta, syn::Meta::Path(_)) {
            DeriveProfile::Full
        } else {
            let mode = attr.parse_args::<syn::Ident>()?;
            if mode != "compat" {
                return Err(syn::Error::new_spanned(mode, "expected bffi_full(compat)"));
            }
            DeriveProfile::Compat
        };
    }
    Ok(profile)
}

pub fn record(
    target: &TokenStream,
    name: &str,
    fields: &[(&syn::Ident, &Type)],
) -> syn::Result<TokenStream> {
    let count = fields.len();
    let definitions = fields
        .iter()
        .map(|(ident, ty)| field(&ident.to_string(), ty))
        .collect::<syn::Result<Vec<_>>>()?;
    let reads = fields.iter().map(|(ident, ty)| {
        let name = ident.to_string();
        quote!(#ident: <#ty as Wire>::read(reader, &format!("{path}.{}", #name))?)
    });
    let writes = fields.iter().map(|(ident, ty)| {
        let name = ident.to_string();
        quote!(<#ty as Wire>::write(&self.#ident, writer, &format!("{path}.{}", #name))?;)
    });
    Ok(quote! {
        impl ::bffi::full::schema::Named for #target {
            const ID: &'static str = #name;
            fn declaration() -> ::bffi::full::contract::Descriptor {
                use ::bffi::full::schema;
                schema::object([("id", schema::text(Self::ID)), ("name", schema::text(#name)),
                    ("kind", schema::text("record")), ("fields", schema::array(vec![#(#definitions),*]))])
            }
        }
        impl ::bffi::full::value::Wire for #target {
            fn read(reader: &mut ::bffi::full::value::Reader<'_>, path: &str) -> ::bffi::full::value::Checked<Self> {
                use ::bffi::full::value::Wire;
                reader.record(#count, path)?;
                let value = Self { #(#reads),* };
                reader.leave();
                Ok(value)
            }
            fn write(&self, writer: &mut ::bffi::full::value::Writer, path: &str) -> ::bffi::full::value::Checked<()> {
                use ::bffi::full::value::Wire;
                writer.record(#count, path)?;
                #(#writes)*
                writer.leave();
                Ok(())
            }
        }
        impl ::bffi::full::value::Element for #target {}
        impl ::bffi::BffiStreamItem<::bffi::full::value::StreamItem> for #target {
            fn encode_into(&self, writer: &mut ::bffi::full::value::Writer) -> ::bffi::full::value::Checked<()> {
                ::bffi::full::value::Wire::write(self, writer, "$.item")
            }
        }
    })
}

pub fn enumeration(item: &syn::DeriveInput, data: &syn::DataEnum) -> syn::Result<TokenStream> {
    let name = &item.ident;
    if !item.generics.params.is_empty() || data.variants.is_empty() {
        return Err(syn::Error::new_spanned(
            name,
            "expected a concrete nonempty enum",
        ));
    }
    let enum_name = name.to_string();
    let payload = data
        .variants
        .iter()
        .any(|variant| !variant.fields.is_empty());
    let mut metadata = Vec::new();
    let mut reads = Vec::new();
    let mut writes = Vec::new();
    for variant in &data.variants {
        let ident = &variant.ident;
        let variant_name = ident.to_string();
        let mut declarations = Vec::new();
        let mut decode = Vec::new();
        let mut encode = Vec::new();
        let mut members = Vec::new();
        let count = 1 + variant.fields.len();
        for (i, field) in variant.fields.iter().enumerate() {
            let binding = field
                .ident
                .clone()
                .unwrap_or_else(|| quote::format_ident!("_{i}"));
            if binding == "kind" {
                return Err(syn::Error::new_spanned(
                    field,
                    "field shadows enum discriminator",
                ));
            }
            let field_name = binding.to_string();
            let ty = &field.ty;
            declarations.push(self::field(&field_name, ty)?);
            decode.push(quote!(<#ty as Wire>::read(reader, &format!("{path}.{}", #field_name))?));
            encode.push(quote!(<#ty as Wire>::write(#binding, writer, &format!("{path}.{}", #field_name))?;));
            members.push(binding);
        }
        let (pattern, constructor) = match &variant.fields {
            syn::Fields::Unit => (quote!(Self::#ident), quote!(Self::#ident)),
            syn::Fields::Named(_) => (
                quote!(Self::#ident { #(#members),* }),
                quote!(Self::#ident { #(#members: #decode),* }),
            ),
            syn::Fields::Unnamed(_) => (
                quote!(Self::#ident(#(#members),*)),
                quote!(Self::#ident(#(#decode),*)),
            ),
        };
        metadata.push(quote!(schema::object([
            ("id", schema::text(#variant_name)), ("name", schema::text(#variant_name)),
            ("fields", schema::array(vec![#(#declarations),*])),
        ])));
        let validate = payload.then(|| quote!(value::exact(count, #count, path)?;));
        reads.push(quote!(#variant_name => { #validate #constructor }));
        let begin = payload.then(|| quote!(writer.record(#count, path)?;));
        let end = payload.then(|| quote!(writer.leave();));
        writes.push(
            quote!(#pattern => { #begin writer.text(#variant_name, path)?; #(#encode)* #end }),
        );
    }
    let begin = payload.then(|| {
        quote! {
            let count = reader.container(7, 1, path)?;
            if count == 0 { return Err(value::Invalid::shape(path, "missing enum variant")); }
        }
    });
    let end = payload.then(|| quote!(reader.leave();));
    Ok(quote! {
        impl ::bffi::full::schema::Named for #name {
            const ID: &'static str = #enum_name;
            fn declaration() -> ::bffi::full::contract::Descriptor {
                use ::bffi::full::schema;
                schema::object([("id", schema::text(Self::ID)), ("name", schema::text(#enum_name)),
                    ("kind", schema::text("enum")), ("variants", schema::array(vec![#(#metadata),*]))])
            }
        }
        impl ::bffi::full::value::Wire for #name {
            fn read(reader: &mut ::bffi::full::value::Reader<'_>, path: &str) -> ::bffi::full::value::Checked<Self> {
                use ::bffi::full::value::{self, Wire};
                #begin
                let value = match reader.text(false, path)? {
                    #(#reads,)*
                    _ => return Err(value::Invalid::shape(path, "unknown enum variant")),
                };
                #end
                Ok(value)
            }
            fn write(&self, writer: &mut ::bffi::full::value::Writer, path: &str) -> ::bffi::full::value::Checked<()> {
                use ::bffi::full::value::Wire;
                match self { #(#writes),* }
                Ok(())
            }
        }
        impl ::bffi::full::value::Element for #name {}
        impl ::bffi::BffiStreamItem<::bffi::full::value::StreamItem> for #name {
            fn encode_into(&self, writer: &mut ::bffi::full::value::Writer) -> ::bffi::full::value::Checked<()> {
                ::bffi::full::value::Wire::write(self, writer, "$.item")
            }
        }
    })
}

/// Legacy expansions add full-1 evidence only where no downstream custom
/// Wire implementation is required. Named legacy components can opt in
/// explicitly at the source declaration.
pub fn legacy_compatible(ty: &Type) -> bool {
    if scalar(ty).is_some() || matches!(name(ty).as_deref(), Some("String" | "CopiedBuf")) {
        return true;
    }
    if matches!(name(ty).as_deref(), Some("Vec" | "Option")) {
        return generic_args(ty)
            .first()
            .is_some_and(|item| legacy_compatible(item));
    }
    false
}
