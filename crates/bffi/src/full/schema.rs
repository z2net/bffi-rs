//! Descriptor constructors used by Rust source expansions.
use super::contract::Descriptor;

/// Implement alongside Wire (and Element for Vec) when migrating a hand-written
/// codec. Register the type in the module's types table. The declaration is
/// sealed with the other named shapes and checked at both sync boundaries.
pub trait Named {
    const ID: &'static str;
    fn declaration() -> Descriptor;
    fn family() -> Option<super::error::Registration> {
        None
    }
}

pub fn text(value: &str) -> Descriptor {
    Descriptor::Text(value.into())
}
pub fn array(value: Vec<Descriptor>) -> Descriptor {
    Descriptor::Array(value)
}

pub fn object<const N: usize>(fields: [(&str, Descriptor); N]) -> Descriptor {
    Descriptor::Object(
        fields
            .into_iter()
            .map(|(key, value)| (key.into(), value))
            .collect(),
    )
}

pub fn kind(value: &str) -> Descriptor {
    object([("kind", text(value))])
}

pub fn repr(kind: &str, repr: &str) -> Descriptor {
    object([("kind", text(kind)), ("repr", text(repr))])
}

pub fn item(kind: &str, item: Descriptor) -> Descriptor {
    object([("kind", text(kind)), ("item", item)])
}

pub fn fixed(item: Descriptor, n: usize) -> Descriptor {
    let n = u32::try_from(n).unwrap_or(u32::MAX);
    object([
        ("kind", text("fixed")),
        ("item", item),
        ("n", Descriptor::Number(n)),
    ])
}

pub fn reference(id: &str) -> Descriptor {
    object([("kind", text("ref")), ("id", text(id))])
}

pub fn field(name: &str, ty: Descriptor) -> Descriptor {
    object([("id", text(name)), ("name", text(name)), ("type", ty)])
}

pub fn param(name: &str, ty: Descriptor, access: &str) -> Descriptor {
    object([
        ("id", text(name)),
        ("name", text(name)),
        ("type", ty),
        ("access", text(access)),
    ])
}

pub fn handle(resource: &str, target: &str) -> Descriptor {
    object([
        ("kind", text("handle")),
        ("resource", text(resource)),
        ("targetId", text(target)),
    ])
}
