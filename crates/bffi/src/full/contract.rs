//! Canonical full-1 descriptor and ABI projection. Historical descriptors have
//! separate readers and emitters.
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{self, Write};

pub const VERSIONS: [u32; 5] = [2, 3, 3, 2, 2];
pub const FAST_VERSIONS: [u32; 5] = [2, 4, 4, 3, 3];
pub const METADATA_BYTES: usize = 8 << 20;
pub const DEPTH: usize = 64;
pub const SEPARATORS: usize = 262_144;
pub const ROWS: usize = 8192;
pub const WIRE_BYTES: usize = 64 << 20;
pub const WIRE_NODES: usize = 1_048_576;
pub const WIRE_CHILDREN: usize = 262_144;
pub const ERROR_BYTES: usize = 1 << 20;
pub const DOMAIN: &[u8] = b"bffi.contract.full-1\0";

/// Versioned canonical table. The Bun package ships an identical copy for
/// standalone npm use. The fixture test compares both files byte for byte.
pub const ABI_TABLE: &str = include_str!("full-1-abi.json");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Stage {
    Parse,
    Schema,
    Load,
    Probe,
    Negotiate,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompatibilityError {
    pub stage: Stage,
    pub path: String,
    pub reason: &'static str,
}

impl fmt::Display for CompatibilityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?} {} {}", self.stage, self.path, self.reason)
    }
}

impl std::error::Error for CompatibilityError {}

type Result<T> = std::result::Result<T, CompatibilityError>;

fn error(stage: Stage, path: &str, reason: &'static str) -> CompatibilityError {
    CompatibilityError {
        stage,
        path: path.into(),
        reason,
    }
}

fn check(ok: bool, path: &str, reason: &'static str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(error(Stage::Schema, path, reason))
    }
}

/// ASCII JSON descriptor input. Validated artifacts expose only values that
/// satisfy the closed full-1 grammar. Generated descriptor builders may
/// construct this tree without relying on the text parser.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Descriptor {
    Null,
    Bool(bool),
    Number(u32),
    Text(String),
    Array(Vec<Self>),
    Object(BTreeMap<String, Self>),
}

use Descriptor::{Array, Bool, Null, Number, Object, Text};
type ObjectMap = BTreeMap<String, Descriptor>;

fn field(p: &str, k: &str) -> String {
    format!("{p}.{k}")
}
fn at(p: &str, i: usize) -> String {
    format!("{p}[{i}]")
}

fn bound(source: &[u8]) -> Result<()> {
    if source.len() > METADATA_BYTES {
        return Err(error(Stage::Parse, "$", "METADATA_LIMIT_8388608"));
    }
    let (mut quoted, mut depth, mut separators) = (false, 0i32, 0);
    for &byte in source {
        if !(32..=126).contains(&byte) || byte == b'\\' {
            return Err(error(Stage::Parse, "$", "NONCANONICAL_ENCODING"));
        }
        if byte == b'"' {
            quoted = !quoted;
        }
        if quoted {
            continue;
        }
        match byte {
            b'[' | b'{' => {
                depth += 1;
                separators += 1;
            }
            b']' | b'}' => depth -= 1,
            b',' | b':' => separators += 1,
            _ => {}
        }
        if depth < 0 || depth as usize > DEPTH || separators > SEPARATORS {
            return Err(error(Stage::Parse, "$", "STRUCTURE_LIMIT"));
        }
    }
    Ok(())
}

struct Parser<'a> {
    input: &'a [u8],
    next: usize,
}

impl Parser<'_> {
    fn spaces(&mut self) {
        while self
            .input
            .get(self.next)
            .is_some_and(u8::is_ascii_whitespace)
        {
            self.next += 1;
        }
    }
    fn take(&mut self, byte: u8) -> bool {
        self.spaces();
        if self.input.get(self.next) != Some(&byte) {
            return false;
        }
        self.next += 1;
        true
    }
    fn text(&mut self, path: &str) -> Result<String> {
        let invalid = || error(Stage::Parse, path, "INVALID_JSON");
        if !self.take(b'"') {
            return Err(invalid());
        }
        let start = self.next;
        let n = self.input[start..]
            .iter()
            .position(|b| *b == b'"')
            .ok_or_else(invalid)?;
        self.next += n + 1;
        let s = std::str::from_utf8(&self.input[start..start + n]).map_err(|_| invalid())?;
        Ok(s.into())
    }
    fn value(&mut self, p: &str, depth: usize) -> Result<Descriptor> {
        let invalid = || error(Stage::Parse, p, "INVALID_JSON");
        if depth > DEPTH {
            return Err(error(Stage::Parse, p, "STRUCTURE_LIMIT"));
        }
        self.spaces();
        if self.take(b'{') {
            let mut map = BTreeMap::new();
            if !self.take(b'}') {
                loop {
                    let key = self.text(p)?;
                    let path = field(p, &key);
                    if !self.take(b':') {
                        return Err(invalid());
                    }
                    if map.contains_key(&key) {
                        return Err(error(Stage::Parse, &path, "DUPLICATE"));
                    }
                    map.insert(key, self.value(&path, depth + 1)?);
                    if self.take(b'}') {
                        break;
                    }
                    if !self.take(b',') {
                        return Err(invalid());
                    }
                }
            }
            return Ok(Object(map));
        }
        if self.take(b'[') {
            let mut items = Vec::new();
            if !self.take(b']') {
                loop {
                    items.push(self.value(&at(p, items.len()), depth + 1)?);
                    if self.take(b']') {
                        break;
                    }
                    if !self.take(b',') {
                        return Err(invalid());
                    }
                }
            }
            return Ok(Array(items));
        }
        if self.input.get(self.next) == Some(&b'"') {
            return self.text(p).map(Text);
        }
        for (keyword, value) in [("true", Bool(true)), ("false", Bool(false)), ("null", Null)] {
            if self.input[self.next..].starts_with(keyword.as_bytes()) {
                self.next += keyword.len();
                return Ok(value);
            }
        }
        let start = self.next;
        while self.input.get(self.next).is_some_and(u8::is_ascii_digit) {
            self.next += 1;
        }
        let s = std::str::from_utf8(&self.input[start..self.next]).map_err(|_| invalid())?;
        s.parse().map(Number).map_err(|_| invalid())
    }
}
fn parse_json(input: &[u8]) -> Result<Descriptor> {
    let mut parser = Parser { input, next: 0 };
    let value = parser.value("$", 0)?;
    parser.spaces();
    if parser.next != input.len() {
        return Err(error(Stage::Parse, "$", "INVALID_JSON"));
    }
    Ok(value)
}

fn canonical(value: &Descriptor, out: &mut String) {
    match value {
        Null => out.push_str("null"),
        Bool(x) => out.push_str(if *x { "true" } else { "false" }),
        Number(x) => {
            let _ = write!(out, "{x}");
        }
        Text(x) => {
            out.push('"');
            out.push_str(x);
            out.push('"');
        }
        Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i != 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        Object(items) => {
            out.push('{');
            for (i, (key, value)) in items.iter().enumerate() {
                if i != 0 {
                    out.push(',');
                }
                out.push('"');
                out.push_str(key);
                out.push_str("\":");
                canonical(value, out);
            }
            out.push('}');
        }
    }
}

fn object<'a>(v: &'a mut Descriptor, p: &str, keys: &str) -> Result<&'a mut ObjectMap> {
    let Object(r) = v else {
        return Err(error(Stage::Schema, p, "EXPECTED_OBJECT"));
    };
    shape(r, p, keys)?;
    Ok(r)
}

fn shape(r: &ObjectMap, p: &str, keys: &str) -> Result<()> {
    for k in keys.split(' ') {
        check(r.contains_key(k), &field(p, k), "MISSING_FIELD")?;
    }
    for k in r.keys() {
        check(
            keys.split(' ').any(|key| key == k),
            &field(p, k),
            "UNKNOWN_FIELD",
        )?;
    }
    Ok(())
}
fn obj<'a>(v: &'a Descriptor, p: &str) -> Result<&'a ObjectMap> {
    match v {
        Object(r) => Ok(r),
        _ => Err(error(Stage::Schema, p, "EXPECTED_OBJECT")),
    }
}
fn array<'a>(v: &'a Descriptor, p: &str) -> Result<&'a [Descriptor]> {
    match v {
        Array(a) => Ok(a),
        _ => Err(error(Stage::Schema, p, "EXPECTED_ARRAY")),
    }
}
fn array_mut<'a>(v: &'a mut Descriptor, p: &str) -> Result<&'a mut Vec<Descriptor>> {
    match v {
        Array(a) => Ok(a),
        _ => Err(error(Stage::Schema, p, "EXPECTED_ARRAY")),
    }
}
fn get<'a>(r: &'a ObjectMap, key: &str) -> &'a Descriptor {
    r.get(key).unwrap_or(&Null)
}
fn get_mut<'a>(r: &'a mut ObjectMap, key: &str, p: &str) -> Result<&'a mut Descriptor> {
    r.get_mut(key)
        .ok_or_else(|| error(Stage::Schema, &field(p, key), "MISSING_FIELD"))
}
fn str_value(v: &Descriptor) -> &str {
    if let Text(s) = v { s } else { "" }
}
fn word<'a>(r: &'a ObjectMap, key: &str) -> &'a str {
    str_value(get(r, key))
}
fn kind(v: &Descriptor) -> &str {
    if let Object(r) = v {
        word(r, "kind")
    } else {
        ""
    }
}

fn pick<'a>(v: &'a Descriptor, p: &str, choices: &[&str]) -> Result<&'a str> {
    let s = str_value(v);
    check(choices.contains(&s), p, "INVALID_VARIANT")?;
    Ok(s)
}
fn num(v: &Descriptor, p: &str, min: u32, max: u32) -> Result<u32> {
    match v {
        Number(n) if (min..=max).contains(n) => Ok(*n),
        _ => Err(error(Stage::Schema, p, "INTEGER_RANGE")),
    }
}
fn flag(v: &Descriptor, p: &str) -> Result<bool> {
    match v {
        Bool(b) => Ok(*b),
        _ => Err(error(Stage::Schema, p, "EXPECTED_BOOLEAN")),
    }
}
fn token<'a>(v: &'a Descriptor, p: &str) -> Result<&'a str> {
    let s = str_value(v);
    check(
        (1..=128).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
        p,
        "INVALID_ID",
    )?;
    Ok(s)
}
const PROTOTYPE: &[&str] = &[
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
    "prototype",
    "then",
];
const BINDING_WORDS: &[&str] = &[
    "arguments",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "eval",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "function",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "interface",
    "let",
    "new",
    "null",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "typeof",
    "var",
    "void",
    "while",
    "with",
    "yield",
];
const API: &[&str] = &[
    "contract",
    "load",
    "ownerStats",
    "types",
    "batch",
    "callbacks",
    "pools",
    "destination",
    "claim",
    "revokeExport",
    "close",
    "dispose",
    "closed",
    "pump",
    "pumpUntil",
    "snapshot",
    "lost",
    "registry",
    "activity",
];
const MEMBER: &[&str] = &[
    "release",
    "clone",
    "retain",
    "shareTo",
    "transferTo",
    "downgrade",
];

fn name(v: &Descriptor, p: &str, reserved: &[&str]) -> Result<()> {
    let s = str_value(v);
    let ident = |b: u8| b.is_ascii_alphabetic() || b"_$".contains(&b);
    check(
        (1..=128).contains(&s.len())
            && s.bytes().next().is_some_and(ident)
            && s.bytes().all(|b| ident(b) || b.is_ascii_digit()),
        p,
        "INVALID_NAME",
    )?;
    check(
        !PROTOTYPE.contains(&s) && !BINDING_WORDS.contains(&s) && !reserved.contains(&s),
        p,
        "RESERVED_NAME",
    )
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Context {
    Value,
    Param,
    Result,
    Item,
    Constructor,
    Error,
    JsArg,
    JsResult,
    NativeArg,
    NativeResult,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Site {
    Free,
    Constructor,
    Getter,
    Method,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Role {
    Value,
    Family,
    Callback,
}

struct Reference {
    id: String,
    path: String,
    role: Role,
    inline: Option<String>,
}
#[derive(Default)]
struct Normalizer {
    sealed: bool,
    rows: usize,
    extended: bool,
    references: Vec<Reference>,
}

const SCALARS: &[&str] = &[
    "bool", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64",
];
const DIRECT: &[&str] = &["bool", "i32", "u32", "i64", "u64"];
fn key_type(v: &Descriptor) -> bool {
    match kind(v) {
        "utf8" | "nonzero" => true,
        "scalar" => obj(v, "$").is_ok_and(|r| !matches!(word(r, "repr"), "f32" | "f64")),
        _ => false,
    }
}
fn direct_type(v: &Descriptor) -> bool {
    kind(v) == "scalar" && obj(v, "$").is_ok_and(|r| DIRECT.contains(&word(r, "repr")))
}

impl Normalizer {
    fn count(&mut self, p: &str) -> Result<()> {
        self.rows += 1;
        check(self.rows <= ROWS, p, "ROW_LIMIT_8192")
    }

    fn table(
        &mut self,
        v: &mut Descriptor,
        p: &str,
        sorted: bool,
        mut visit: impl FnMut(&mut Self, &mut Descriptor, &str) -> Result<()>,
    ) -> Result<()> {
        let mut ids = BTreeSet::new();
        let mut names = BTreeSet::new();
        let items = array_mut(v, p)?;
        for (i, item) in items.iter_mut().enumerate() {
            let path = at(p, i);
            self.count(&path)?;
            visit(self, item, &path)?;
            let r = obj(item, &path)?;
            check(
                ids.insert(word(r, "id").to_owned()),
                &field(&path, "id"),
                "DUPLICATE",
            )?;
            check(
                names.insert(word(r, "name").to_owned()),
                &field(&path, "name"),
                "DUPLICATE",
            )?;
        }
        if sorted && self.sealed {
            for (i, pair) in items.windows(2).enumerate() {
                if identity(&pair[0]) >= identity(&pair[1]) {
                    return Err(error(
                        Stage::Parse,
                        &field(&at(p, i + 1), "id"),
                        "NONCANONICAL_ORDER",
                    ));
                }
            }
        }
        if sorted {
            items.sort_by(|a, b| identity(a).cmp(identity(b)));
        }
        Ok(())
    }

    fn reference(
        &mut self,
        v: &Descriptor,
        p: &str,
        role: Role,
        inline: Option<&str>,
    ) -> Result<()> {
        self.references.push(Reference {
            id: token(v, p)?.into(),
            path: p.into(),
            role,
            inline: inline.map(str::to_owned),
        });
        Ok(())
    }

    fn ty(
        &mut self,
        v: &Descriptor,
        p: &str,
        ctx: Context,
        inline: Option<&str>,
        depth: usize,
    ) -> Result<()> {
        check(depth <= DEPTH, p, "STRUCTURE_LIMIT")?;
        let r = obj(v, p)?;
        let kind = word(r, "kind");
        let native = matches!(ctx, Context::NativeArg | Context::NativeResult);
        let callback = native || matches!(ctx, Context::JsArg | Context::JsResult);
        if callback {
            check(
                matches!(kind, "scalar" | "utf8")
                    || (native && matches!(kind, "bytes" | "wire"))
                    || (ctx == Context::NativeResult && kind == "unit"),
                p,
                "CALLBACK_TYPE",
            )?;
        }
        if ctx == Context::Error {
            check(
                matches!(kind, "scalar" | "utf8" | "bytes" | "ref"),
                p,
                "ERROR_PAYLOAD_TYPE",
            )?;
        }
        if ctx == Context::Constructor {
            check(kind == "handle", p, "CONSTRUCTOR_HANDLE")?;
        }
        let keys = match kind {
            "scalar" | "nonzero" => "kind repr",
            "utf8" | "bytes" | "unit" | "wire" | "duration" => "kind",
            "ref" => "kind id",
            "handle" => "kind resource targetId",
            "option" | "seq" | "set" => "kind item",
            "fixed" => "kind item n",
            "tuple" => "kind items",
            "map" => "kind key value",
            _ => return Err(error(Stage::Schema, &field(p, "kind"), "INVALID_VARIANT")),
        };
        shape(r, p, keys)?;
        if matches!(
            kind,
            "fixed" | "tuple" | "map" | "set" | "nonzero" | "duration"
        ) {
            self.extended = true;
        }
        match kind {
            "scalar" | "nonzero" => {
                let path = field(p, "repr");
                let repr = pick(get(r, "repr"), &path, SCALARS)?;
                if kind == "nonzero" {
                    check(
                        !matches!(repr, "bool" | "f32" | "f64"),
                        &path,
                        "NONZERO_INTEGER",
                    )?;
                }
                if callback {
                    check(
                        matches!(repr, "i32" | "i64" | "u64" | "f64" | "bool"),
                        &path,
                        "CALLBACK_REPR",
                    )?;
                }
            }
            "unit" => check(
                matches!(ctx, Context::Result | Context::NativeResult),
                p,
                "UNIT_CONTEXT",
            )?,
            "wire" => check(native, p, "WIRE_CONTEXT")?,
            "ref" => self.reference(get(r, "id"), &field(p, "id"), Role::Value, inline)?,
            "handle" => {
                let resource = pick(
                    get(r, "resource"),
                    &field(p, "resource"),
                    &["instance", "callback", "weak"],
                )?;
                let target = field(p, "targetId");
                if ctx == Context::Param && resource == "callback" {
                    self.reference(get(r, "targetId"), &target, Role::Callback, None)?;
                } else {
                    token(get(r, "targetId"), &target)?;
                    check(
                        ctx == Context::Constructor && resource == "instance",
                        p,
                        "HANDLE_CONTEXT",
                    )?;
                }
            }
            "option" | "fixed" | "seq" | "set" => {
                let item = get(r, "item");
                let keep_inline = if matches!(kind, "option" | "fixed") {
                    inline
                } else {
                    None
                };
                self.ty(
                    item,
                    &field(p, "item"),
                    Context::Value,
                    keep_inline,
                    depth + 1,
                )?;
                let child = self::kind(item);
                if kind == "option" {
                    check(
                        child != "option" && ctx != Context::Item,
                        p,
                        "OPTION_CONTEXT",
                    )?;
                    check(
                        ctx != Context::Result || !matches!(child, "scalar" | "nonzero"),
                        p,
                        "OPTION_RESULT",
                    )?;
                }
                if kind == "fixed" {
                    num(get(r, "n"), &field(p, "n"), 0, WIRE_CHILDREN as u32)?;
                }
                if kind == "set" {
                    check(key_type(item), &field(p, "item"), "INVALID_KEY_TYPE")?;
                }
            }
            "tuple" => {
                let path = field(p, "items");
                let items = array(get(r, "items"), &path)?;
                check((1..=32).contains(&items.len()), &path, "TUPLE_ARITY")?;
                for (i, item) in items.iter().enumerate() {
                    self.ty(item, &at(&path, i), Context::Value, inline, depth + 1)?;
                }
            }
            "map" => {
                let key = get(r, "key");
                self.ty(key, &field(p, "key"), Context::Value, None, depth + 1)?;
                check(key_type(key), &field(p, "key"), "INVALID_KEY_TYPE")?;
                self.ty(
                    get(r, "value"),
                    &field(p, "value"),
                    Context::Value,
                    None,
                    depth + 1,
                )?;
            }
            _ => {}
        }
        Ok(())
    }

    fn fields(
        &mut self,
        v: &mut Descriptor,
        p: &str,
        ctx: Context,
        inline: Option<&str>,
        discriminant: bool,
    ) -> Result<()> {
        self.table(v, p, false, |n, v, p| {
            let r = obj(v, p)?;
            shape(r, p, "id name type")?;
            token(get(r, "id"), &field(p, "id"))?;
            name(get(r, "name"), &field(p, "name"), &[])?;
            check(
                !discriminant || word(r, "name") != "kind",
                &field(p, "name"),
                "RESERVED_DISCRIMINANT",
            )?;
            n.ty(get(r, "type"), &field(p, "type"), ctx, inline, 0)
        })
    }

    fn declaration(&mut self, v: &mut Descriptor, p: &str) -> Result<()> {
        let r = obj(v, p)?;
        let kind = pick(
            get(r, "kind"),
            &field(p, "kind"),
            &["record", "enum", "error"],
        )?
        .to_owned();
        let id = token(get(r, "id"), &field(p, "id"))?.to_owned();
        name(get(r, "name"), &field(p, "name"), &[])?;
        if kind == "record" {
            let r = object(v, p, "id name kind fields")?;
            return self.fields(
                get_mut(r, "fields", p)?,
                &field(p, "fields"),
                Context::Value,
                Some(&id),
                false,
            );
        }
        let r = object(v, p, "id name kind variants")?;
        let mut codes = BTreeSet::new();
        self.table(
            get_mut(r, "variants", p)?,
            &field(p, "variants"),
            true,
            |n, v, p| {
                let r = object(
                    v,
                    p,
                    if kind == "error" {
                        "id name code fields"
                    } else {
                        "id name fields"
                    },
                )?;
                token(get(r, "id"), &field(p, "id"))?;
                name(get(r, "name"), &field(p, "name"), &[])?;
                if kind == "error" {
                    let path = field(p, "code");
                    let code = num(get(r, "code"), &path, 4096, 65535)?;
                    check(codes.insert(code), &path, "DUPLICATE")?;
                }
                let context = if kind == "error" {
                    Context::Error
                } else {
                    Context::Value
                };
                n.fields(
                    get_mut(r, "fields", p)?,
                    &field(p, "fields"),
                    context,
                    Some(&id),
                    kind == "enum",
                )
            },
        )
    }

    fn failure(&mut self, v: &Descriptor, p: &str) -> Result<()> {
        if *v == Null {
            return Ok(());
        }
        let r = obj(v, p)?;
        match pick(get(r, "kind"), &field(p, "kind"), &["converted", "family"])? {
            "converted" => shape(r, p, "kind"),
            _ => {
                shape(r, p, "kind id")?;
                self.reference(get(r, "id"), &field(p, "id"), Role::Family, None)
            }
        }
    }

    fn params(&mut self, v: &mut Descriptor, p: &str, mode: &str, ctx: Context) -> Result<()> {
        self.table(v, p, false, |n, v, p| {
            let r = obj(v, p)?;
            shape(r, p, "id name type access")?;
            token(get(r, "id"), &field(p, "id"))?;
            name(get(r, "name"), &field(p, "name"), &[])?;
            let ty = get(r, "type");
            n.ty(ty, &field(p, "type"), ctx, None, 0)?;
            let access = pick(
                get(r, "access"),
                &field(p, "access"),
                &["value", "borrow-call", "copy-before-return"],
            )?;
            let view = if kind(ty) == "option" {
                obj(ty, p).map(|r| get(r, "item"))?
            } else {
                ty
            };
            check(
                access == "value"
                    || (ctx == Context::Param
                        && matches!(kind(view), "utf8" | "bytes")
                        && (access != "borrow-call" || mode == "sync")),
                &field(p, "access"),
                if ctx == Context::Param {
                    "ACCESS_CONTEXT"
                } else {
                    "CALLBACK_ACCESS"
                },
            )
        })
    }

    fn function(&mut self, v: &mut Descriptor, p: &str, site: Site, class_id: &str) -> Result<()> {
        let r = object(
            v,
            p,
            "id name mode params result failure itemFailure resource receiver route batch",
        )?;
        token(get(r, "id"), &field(p, "id"))?;
        if site != Site::Constructor || word(r, "name") != "constructor" {
            name(
                get(r, "name"),
                &field(p, "name"),
                if site == Site::Free { API } else { MEMBER },
            )?;
        }
        let mode = pick(
            get(r, "mode"),
            &field(p, "mode"),
            &["sync", "task", "pull", "push", "iter"],
        )?
        .to_owned();
        let stream = matches!(mode.as_str(), "pull" | "push" | "iter");
        let receiver = pick(
            get(r, "receiver"),
            &field(p, "receiver"),
            &["none", "read", "write", "take", "box"],
        )?;
        let allowed = match site {
            Site::Method => receiver != "none",
            Site::Getter => receiver == "read",
            _ => receiver == "none",
        };
        check(allowed, &field(p, "receiver"), "RECEIVER_CONTEXT")?;
        self.params(
            get_mut(r, "params", p)?,
            &field(p, "params"),
            &mode,
            Context::Param,
        )?;
        let result = get(r, "result");
        let context = if site == Site::Constructor {
            Context::Constructor
        } else if stream {
            Context::Item
        } else {
            Context::Result
        };
        self.ty(result, &field(p, "result"), context, None, 0)?;
        let params = array(get(r, "params"), &field(p, "params"))?;
        let failure = get(r, "failure");
        self.failure(failure, &field(p, "failure"))?;
        self.failure(get(r, "itemFailure"), &field(p, "itemFailure"))?;
        check(
            stream || *get(r, "itemFailure") == Null,
            &field(p, "itemFailure"),
            "ITEM_FAILURE_CONTEXT",
        )?;
        let resource = if site == Site::Constructor {
            "instance"
        } else if stream {
            "stream"
        } else if mode == "task" {
            "task"
        } else {
            "buffer"
        };
        check(
            word(r, "resource") == resource,
            &field(p, "resource"),
            "RESOURCE_CONTEXT",
        )?;
        if site == Site::Constructor {
            check(mode == "sync", &field(p, "mode"), "CONSTRUCTOR_MODE")?;
            check(
                word(obj(result, p)?, "targetId") == class_id,
                &field(p, "result.targetId"),
                "CONSTRUCTOR_TARGET",
            )?;
        }
        if site == Site::Getter {
            check(
                mode == "sync" && params.is_empty() && kind(result) == "scalar" && *failure == Null,
                p,
                "GETTER_SIGNATURE",
            )?;
        }
        let value_args = |accept: fn(&Descriptor) -> bool| {
            params.iter().all(|v| {
                obj(v, p).is_ok_and(|r| word(r, "access") == "value" && accept(get(r, "type")))
            })
        };
        let direct = site == Site::Free
            && mode == "sync"
            && *failure == Null
            && params.len() <= 2
            && value_args(direct_type)
            && (kind(result) == "unit" || direct_type(result));
        check(
            word(r, "route") == if direct { "direct" } else { "frame" },
            &field(p, "route"),
            "ROUTE_CONTEXT",
        )?;
        let batch = flag(get(r, "batch"), &field(p, "batch"))?;
        check(
            !batch
                || (site == Site::Free
                    && mode == "sync"
                    && value_args(|t| matches!(kind(t), "scalar" | "nonzero"))
                    && matches!(kind(result), "scalar" | "nonzero" | "unit")),
            &field(p, "batch"),
            "BATCH_CONTEXT",
        )
    }

    fn class(&mut self, v: &mut Descriptor, p: &str) -> Result<()> {
        let r = object(
            v,
            p,
            "id name constructor getters methods release flavor ownership clone pool",
        )?;
        let id = token(get(r, "id"), &field(p, "id"))?.to_owned();
        name(get(r, "name"), &field(p, "name"), API)?;
        let constructor = field(p, "constructor");
        self.count(&constructor)?;
        self.function(
            get_mut(r, "constructor", p)?,
            &constructor,
            Site::Constructor,
            &id,
        )?;
        for (key, site) in [("getters", Site::Getter), ("methods", Site::Method)] {
            self.table(get_mut(r, key, p)?, &field(p, key), true, |n, v, p| {
                n.function(v, p, site, &id)
            })?;
        }
        let flavor = pick(
            get(r, "flavor"),
            &field(p, "flavor"),
            &["instance", "async_owned", "callable"],
        )?;
        let ownership = pick(
            get(r, "ownership"),
            &field(p, "ownership"),
            &["local", "shared"],
        )?;
        let clone = flag(get(r, "clone"), &field(p, "clone"))?;
        check(
            word(r, "release") == "release",
            &field(p, "release"),
            "INVALID_RELEASE",
        )?;
        let pool = *get(r, "pool") != Null;
        if pool {
            let path = field(p, "pool");
            let q = obj(get(r, "pool"), &path)?;
            shape(q, &path, "capacity maxBytes")?;
            let cap = num(get(q, "capacity"), &field(&path, "capacity"), 1, 1024)?;
            num(
                get(q, "maxBytes"),
                &field(&path, "maxBytes"),
                cap,
                WIRE_BYTES as u32,
            )?;
            let ctor = obj(get(r, "constructor"), &constructor)?;
            check(
                flavor == "instance"
                    && ownership == "local"
                    && !clone
                    && array(get(ctor, "params"), &constructor)?.is_empty(),
                &path,
                "POOL_CLASS_CONTEXT",
            )?;
        }
        let mut ids = BTreeSet::new();
        let mut names = BTreeSet::new();
        for table in ["getters", "methods"] {
            let path = field(p, table);
            for (i, v) in array(get(r, table), &path)?.iter().enumerate() {
                let path = at(&path, i);
                let f = obj(v, &path)?;
                check(ids.insert(word(f, "id")), &field(&path, "id"), "DUPLICATE")?;
                check(
                    names.insert(word(f, "name")),
                    &field(&path, "name"),
                    "DUPLICATE",
                )?;
                let callback = array(get(f, "params"), &field(&path, "params"))?
                    .iter()
                    .any(|v| obj(v, &path).is_ok_and(|r| kind(get(r, "type")) == "handle"));
                let mode = word(f, "mode");
                if word(f, "receiver") != "read" {
                    check(
                        ownership == "local"
                            && flavor == "instance"
                            && !pool
                            && mode == "sync"
                            && !callback,
                        &field(&path, "receiver"),
                        "EXCLUSIVE_CONTEXT",
                    )?;
                }
                if pool {
                    check(mode == "sync" && !callback, &path, "POOL_MEMBER_CONTEXT")?;
                }
                if mode == "task" {
                    check(
                        flavor == "async_owned",
                        &field(&path, "mode"),
                        "TASK_CLASS_CONTEXT",
                    )?;
                }
            }
        }
        Ok(())
    }

    fn callback(&mut self, v: &mut Descriptor, p: &str) -> Result<()> {
        let r = object(v, p, "id name direction callKind params result")?;
        let js = pick(
            get(r, "direction"),
            &field(p, "direction"),
            &["js", "native"],
        )? == "js";
        pick(
            get(r, "callKind"),
            &field(p, "callKind"),
            &["once", "mut", "fn"],
        )?;
        token(get(r, "id"), &field(p, "id"))?;
        name(get(r, "name"), &field(p, "name"), &[])?;
        let path = field(p, "params");
        self.params(
            get_mut(r, "params", p)?,
            &path,
            "sync",
            if js {
                Context::JsArg
            } else {
                Context::NativeArg
            },
        )?;
        if js {
            check(
                array(get(r, "params"), &path)?.len() <= 2,
                &path,
                "CALLBACK_ARITY",
            )?;
        }
        self.ty(
            get(r, "result"),
            &field(p, "result"),
            if js {
                Context::JsResult
            } else {
                Context::NativeResult
            },
            None,
            0,
        )
    }

    fn graph(&self, types: &[Descriptor], callbacks: &[Descriptor]) -> Result<()> {
        let mut declarations = BTreeMap::new();
        for v in types {
            let r = obj(v, "$.types")?;
            declarations.insert(word(r, "id"), word(r, "kind"));
        }
        let mut callback_ids = BTreeSet::new();
        for v in callbacks {
            callback_ids.insert(word(obj(v, "$.callbacks")?, "id"));
        }
        let mut edges: BTreeMap<&str, Vec<&Reference>> = BTreeMap::new();
        for r in &self.references {
            let target = declarations.get(r.id.as_str()).copied();
            let valid = match r.role {
                Role::Value => matches!(target, Some("enum" | "record")),
                Role::Family => target == Some("error"),
                Role::Callback => callback_ids.contains(r.id.as_str()),
            };
            check(valid, &r.path, "UNRESOLVED_REFERENCE")?;
            if let Some(from) = &r.inline {
                edges.entry(from).or_default().push(r);
            }
        }
        let mut done = BTreeSet::new();
        for &start in edges.keys() {
            if done.contains(start) {
                continue;
            }
            let mut active = BTreeSet::from([start]);
            let mut stack = vec![(start, 0)];
            while let Some((id, i)) = stack.last_mut() {
                if let Some(edge) = edges.get(*id).and_then(|edges| edges.get(*i)) {
                    *i += 1;
                    let child = edge.id.as_str();
                    if done.contains(child) {
                        continue;
                    }
                    check(active.insert(child), &edge.path, "INLINE_CYCLE")?;
                    stack.push((child, 0));
                } else {
                    done.insert(*id);
                    active.remove(*id);
                    stack.pop();
                }
            }
        }
        Ok(())
    }
}

fn identity(v: &Descriptor) -> &str {
    if let Object(r) = v { word(r, "id") } else { "" }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SlotType {
    U8,
    U32,
    I32,
    U64,
    I64,
    F64,
    CStr,
    InBytes,
    OutBytes,
    OutU32,
    OutU64,
}

impl SlotType {
    pub const fn bun(self) -> &'static str {
        match self {
            Self::U8 => "u8",
            Self::U32 => "u32",
            Self::I32 => "i32",
            Self::U64 => "u64",
            Self::I64 => "i64",
            Self::F64 => "f64",
            Self::CStr => "cstring",
            _ => "ptr",
        }
    }
    pub const fn rust(self) -> &'static str {
        match self {
            Self::CStr => "*const c_char",
            Self::InBytes => "*const u8",
            Self::OutBytes => "*mut u8",
            Self::OutU32 => "*mut u32",
            Self::OutU64 => "*mut u64",
            _ => self.bun(),
        }
    }
    pub const fn c(self) -> &'static str {
        match self {
            Self::U8 => "uint8_t",
            Self::U32 => "uint32_t",
            Self::I32 => "int32_t",
            Self::U64 => "uint64_t",
            Self::I64 => "int64_t",
            Self::F64 => "double",
            Self::CStr => "const char *",
            Self::InBytes => "const uint8_t *",
            Self::OutBytes => "uint8_t *",
            Self::OutU32 => "uint32_t *",
            Self::OutU64 => "uint64_t *",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Slot {
    pub role: String,
    pub ty: SlotType,
}

fn scalar_slot(role: &str) -> Slot {
    if role == "capacity" {
        Slot {
            role: role.into(),
            ty: SlotType::U32,
        }
    } else {
        slot(role)
    }
}
fn slot(role: &str) -> Slot {
    let ty = if role.starts_with("out:") || role == "err" {
        SlotType::OutU64
    } else {
        match role {
            "admitted" => SlotType::OutU32,
            "frame" => SlotType::InBytes,
            "destination" | "probe" | "reply" => SlotType::OutBytes,
            "limit" | "index" | "max" | "classIndex" | "callbackIndex" | "exportMode"
            | "probeCapacity" => SlotType::U32,
            _ => SlotType::U64,
        }
    };
    Slot {
        role: role.into(),
        ty,
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Operation {
    pub suffix: String,
    pub symbol: String,
    pub slots: Vec<Slot>,
}

impl Operation {
    fn new(suffix: &str, slots: Vec<Slot>) -> Self {
        Self {
            suffix: suffix.into(),
            symbol: if suffix.starts_with("fast1_") {
                format!("bffi_{suffix}")
            } else {
                format!("bffi_full1_{suffix}")
            },
            slots,
        }
    }

    pub fn c_prototype(&self) -> String {
        let args = self
            .slots
            .iter()
            .map(|s| s.ty.c())
            .collect::<Vec<_>>()
            .join(", ");
        format!("uint32_t {}({args});", self.symbol)
    }

    pub fn rust_prototype(&self) -> String {
        let args = self
            .slots
            .iter()
            .map(|s| s.ty.rust())
            .collect::<Vec<_>>()
            .join(", ");
        format!("unsafe extern \"C\" fn({args}) -> u32")
    }
}

pub fn probe_declaration() -> Operation {
    Operation {
        suffix: "probe".into(),
        symbol: "bffi_contract_probe_v2".into(),
        slots: vec![slot("probe"), slot("probeCapacity")],
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Entry {
    Call,
    Exclusive,
    PoolAcquire,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IndexedRow {
    pub index: u32,
    pub class_index: Option<u32>,
    pub entry: Entry,
    pub row: Descriptor,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Trampoline {
    pub args: Vec<Slot>,
    pub result: Slot,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IndexedCallback {
    pub index: u32,
    pub callback: Descriptor,
    pub trampoline: Option<Trampoline>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Projection {
    pub mask: u64,
    pub required: Vec<String>,
    pub controls: Vec<String>,
    pub operations: Vec<Operation>,
    pub rows: Vec<IndexedRow>,
    pub callbacks: Vec<IndexedCallback>,
}

fn add_row(
    p: &mut Projection,
    bits: &mut BTreeSet<&'static str>,
    task: &mut bool,
    value: &Descriptor,
    class_index: Option<u32>,
    pool: bool,
) -> Result<()> {
    let row = obj(value, "$.functions")?;
    let index = p.rows.len() as u32;
    let exclusive = matches!(word(row, "receiver"), "write" | "take" | "box");
    let entry = if pool {
        Entry::PoolAcquire
    } else if exclusive {
        Entry::Exclusive
    } else {
        Entry::Call
    };
    p.rows.push(IndexedRow {
        index,
        class_index,
        entry,
        row: value.clone(),
    });
    match word(row, "mode") {
        "task" => {
            *task = true;
            bits.insert("async");
        }
        "push" => {
            bits.extend(["async", "stream", "wake-revoke", "push"]);
        }
        "pull" => {
            bits.extend(["stream", "wake-revoke"]);
        }
        "iter" => {
            bits.extend(["stream", "wake-revoke", "sync-iter"]);
        }
        _ => {}
    }
    if exclusive {
        bits.insert("exclusive");
    }
    if *get(row, "batch") == Bool(true) {
        bits.insert("batch");
    }
    if word(row, "route") == "direct" {
        bits.insert("direct");
        let mut slots = vec![slot("owner")];
        for (i, param) in array(get(row, "params"), "$.functions.params")?
            .iter()
            .enumerate()
        {
            let ty = obj(
                get(obj(param, "$.functions.params")?, "type"),
                "$.functions.params.type",
            )?;
            let ty = match word(ty, "repr") {
                "bool" => SlotType::U8,
                "i32" => SlotType::I32,
                "u32" => SlotType::U32,
                "i64" => SlotType::I64,
                "u64" => SlotType::U64,
                _ => {
                    return Err(error(
                        Stage::Schema,
                        "$.functions.params.type",
                        "DIRECT_TYPE",
                    ));
                }
            };
            slots.push(Slot {
                role: format!("arg{i}"),
                ty,
            });
        }
        slots.extend([slot("out:direct"), slot("err")]);
        p.operations
            .push(Operation::new(&format!("direct_{index}"), slots));
    }
    Ok(())
}

fn callback_slot(value: &Descriptor, role: &str) -> Result<Slot> {
    let r = obj(value, "$.callbacks")?;
    let ty = if word(r, "kind") == "utf8" {
        SlotType::CStr
    } else {
        match word(r, "repr") {
            "bool" => SlotType::U8,
            "i32" => SlotType::I32,
            "i64" => SlotType::I64,
            "u64" => SlotType::U64,
            "f64" => SlotType::F64,
            _ => return Err(error(Stage::Schema, "$.callbacks", "CALLBACK_TYPE")),
        }
    };
    Ok(Slot {
        role: role.into(),
        ty,
    })
}

fn project(root: &ObjectMap, extended: bool) -> Result<Projection> {
    let bytes = parse_json(ABI_TABLE.as_bytes())?;
    let abi = obj(&bytes, "$.abi")?;
    let mut out = Projection::default();
    let mut task = false;
    let mut getters = false;
    let advertised = array(get(root, "required"), "$.required")?;
    let mut bits = BTreeSet::from([
        "typed-wire",
        "error-frame",
        "bounded",
        "owner",
        "copy-release",
    ]);
    for optional in ["registry", "activity", "native-stack"] {
        if advertised.iter().any(|v| str_value(v) == optional) {
            bits.insert(optional);
        }
    }
    check(
        !bits.contains("activity") || bits.contains("registry"),
        "$.required",
        "ACTIVITY_REQUIRES_REGISTRY",
    )?;
    for f in array(get(root, "functions"), "$.functions")? {
        add_row(&mut out, &mut bits, &mut task, f, None, false)?;
    }
    for (i, c) in array(get(root, "classes"), "$.classes")?.iter().enumerate() {
        bits.insert("classes");
        let c = obj(c, "$.classes")?;
        if *get(c, "clone") == Bool(true) {
            bits.insert("instance-clone");
        }
        if word(c, "ownership") == "shared" {
            bits.extend(["instance-shared", "instance-weak"]);
        }
        let pool = *get(c, "pool") != Null;
        if pool {
            bits.insert("pool");
        }
        let i = Some(i as u32);
        add_row(
            &mut out,
            &mut bits,
            &mut task,
            get(c, "constructor"),
            i,
            pool,
        )?;
        for members in ["getters", "methods"] {
            for f in array(get(c, members), "$.classes")? {
                getters |= members == "getters";
                add_row(&mut out, &mut bits, &mut task, f, i, false)?;
            }
        }
    }
    let callbacks = array(get(root, "callbacks"), "$.callbacks")?;
    if !callbacks.is_empty() {
        bits.extend(["callbacks", "callback-kinds"]);
    }
    for (index, value) in callbacks.iter().enumerate() {
        let callback = obj(value, "$.callbacks")?;
        let trampoline = if word(callback, "direction") == "js" {
            let mut args = Vec::new();
            for (i, param) in array(get(callback, "params"), "$.callbacks.params")?
                .iter()
                .enumerate()
            {
                let typ = get(obj(param, "$.callbacks.params")?, "type");
                args.push(callback_slot(typ, &format!("arg{i}"))?);
            }
            Some(Trampoline {
                args,
                result: callback_slot(get(callback, "result"), "result")?,
            })
        } else {
            None
        };
        out.callbacks.push(IndexedCallback {
            index: index as u32,
            callback: value.clone(),
            trampoline,
        });
    }
    let js = out.callbacks.iter().any(|c| c.trampoline.is_some());
    if extended {
        bits.insert("values-ext");
    }
    for control in array(get(abi, "controls"), "$.abi.controls")? {
        let [suffix, condition, roles] = array(control, "$.abi.controls")? else {
            return Err(error(Stage::Schema, "$.abi.controls", "ABI_TABLE_ROW"));
        };
        let enabled = match str_value(condition) {
            "base" => true,
            "task" => task,
            "jsCallback" => js,
            bit => bits.contains(bit),
        };
        if enabled {
            out.operations.push(Operation::new(
                str_value(suffix),
                str_value(roles).split(' ').map(slot).collect(),
            ));
        }
    }
    if word(root, "profile") == "fast-1" {
        let spec = parse_json(include_bytes!("fast-1-abi.json"))?;
        let spec = obj(&spec, "$.abi")?;
        let direct = bits.contains("direct");
        check(getters || direct, "$.profile", "NO_SCALAR_ROWS")?;
        if getters {
            out.operations.push(Operation::new(
                "fast1_get",
                word(spec, "get")
                    .split_whitespace()
                    .map(scalar_slot)
                    .collect(),
            ));
        }
        for i in 0..out.operations.len() {
            let op = &out.operations[i];
            if op.suffix.starts_with("direct_") {
                let mut slots = op.slots[..op.slots.len() - 2].to_vec();
                slots.extend(word(spec, "tail").split_whitespace().map(scalar_slot));
                out.operations
                    .push(Operation::new(&format!("fast1_{}", op.suffix), slots));
            }
        }
        for (i, (enabled, name)) in [getters, true, direct]
            .into_iter()
            .zip(array(get(spec, "bits"), "$.abi")?)
            .enumerate()
        {
            if enabled {
                out.mask |= 1 << (24 + i);
                out.required.push(str_value(name).into());
            }
        }
    }
    out.operations.sort_by(|a, b| a.suffix.cmp(&b.suffix));
    out.controls = out.operations.iter().map(|op| op.suffix.clone()).collect();
    for (i, bit) in array(get(abi, "bits"), "$.abi.bits")?.iter().enumerate() {
        if bits.contains(str_value(bit)) {
            out.mask |= 1u64 << i;
        }
    }
    out.required.extend(bits.into_iter().map(str::to_owned));
    out.required.sort();
    Ok(out)
}

fn projection_list(
    v: &Descriptor,
    expected: &[String],
    p: &str,
    sealed: bool,
) -> Result<Descriptor> {
    let mut values = BTreeSet::new();
    let mut previous = None;
    for (i, item) in array(v, p)?.iter().enumerate() {
        let path = at(p, i);
        let item = token(item, &path)?;
        check(values.insert(item), &path, "DUPLICATE")?;
        if sealed && previous.is_some_and(|last| last > item) {
            return Err(error(Stage::Parse, &path, "NONCANONICAL_ORDER"));
        }
        previous = Some(item);
    }
    for (i, (actual, expected)) in values.iter().copied().zip(expected).enumerate() {
        check(actual == expected, &at(p, i), "PROJECTION_MISMATCH")?;
    }
    check(
        values.len() == expected.len(),
        &at(p, values.len().min(expected.len())),
        "PROJECTION_MISMATCH",
    )?;
    Ok(Array(expected.iter().cloned().map(Text).collect()))
}

pub type Sha256 = fn(&[u8]) -> [u8; 32];

#[derive(Debug, Eq, PartialEq)]
pub struct Artifact {
    body: Descriptor,
    source: String,
    canonical_body: String,
    probe: [u8; 64],
    projection: Projection,
}

impl Artifact {
    pub fn body(&self) -> &Descriptor {
        &self.body
    }
    pub fn source(&self) -> &str {
        &self.source
    }
    pub fn canonical_body(&self) -> &str {
        &self.canonical_body
    }
    pub fn probe(&self) -> &[u8; 64] {
        &self.probe
    }
    pub fn projection(&self) -> &Projection {
        &self.projection
    }

    /// Rust compile-time checks for the producer's emitted extern functions.
    /// The app shims must be in scope when compiling this generated source.
    pub fn rust_assertions(&self) -> String {
        let mut source = String::new();
        for op in
            std::iter::once(probe_declaration()).chain(self.projection.operations.iter().cloned())
        {
            let _ = writeln!(source, "const _: {} = {};", op.rust_prototype(), op.symbol);
        }
        source
    }

    /// Capacity failure takes precedence and never changes the caller's bytes.
    pub fn write_probe(&self, out: &mut [u8]) -> u32 {
        if out.len() < self.probe.len() {
            return 10;
        }
        out[..self.probe.len()].copy_from_slice(&self.probe);
        0
    }
}

fn measure(v: &Descriptor, depth: usize, size: &mut usize, separators: &mut usize) -> Result<()> {
    if depth > DEPTH {
        return Err(error(Stage::Parse, "$", "STRUCTURE_LIMIT"));
    }
    let (bytes, nodes) = match v {
        Null | Bool(true) => (4, 0),
        Bool(false) => (5, 0),
        Number(n) => (
            n.checked_ilog10().map_or(1, |digits| digits as usize + 1),
            0,
        ),
        Text(s) => (2 + s.len(), 0),
        Array(items) => {
            for item in items {
                measure(item, depth + 1, size, separators)?;
            }
            (
                2 + items.len().saturating_sub(1),
                1 + items.len().saturating_sub(1),
            )
        }
        Object(items) => {
            for (key, item) in items {
                *size = size.saturating_add(3 + key.len());
                measure(item, depth + 1, size, separators)?;
            }
            let commas = items.len().saturating_sub(1);
            (2 + commas, 1 + items.len() + commas)
        }
    };
    *size = size.saturating_add(bytes);
    *separators = separators.saturating_add(nodes);
    if *size > METADATA_BYTES {
        return Err(error(Stage::Parse, "$", "METADATA_LIMIT_8388608"));
    }
    if *separators > SEPARATORS {
        return Err(error(Stage::Parse, "$", "STRUCTURE_LIMIT"));
    }
    Ok(())
}

fn seal(
    mut value: Descriptor,
    hash: Option<Descriptor>,
    sha256: Sha256,
    derive_controls: bool,
    fast: bool,
) -> Result<Artifact> {
    measure(&value, 0, &mut 0, &mut 0)?;
    let root = object(
        &mut value,
        "$",
        "bffi abiVersion wireVersion errorVersion profile module moduleId required types functions classes callbacks controls",
    )?;
    let versions = if fast { FAST_VERSIONS } else { VERSIONS };
    for (key, num) in [
        ("abiVersion", 2),
        ("bffi", versions[1] as _),
        ("wireVersion", versions[2] as _),
        ("errorVersion", versions[3] as _),
    ] {
        check(
            *get(root, key) == Number(num),
            &field("$", key),
            "UNSUPPORTED_VERSION",
        )?;
    }
    check(
        word(root, "profile") == if fast { "fast-1" } else { "full-1" },
        "$.profile",
        "UNSUPPORTED_VERSION",
    )?;
    name(get(root, "module"), "$.module", &[])?;
    token(get(root, "moduleId"), "$.moduleId")?;
    let mut n = Normalizer {
        sealed: hash.is_some(),
        ..Normalizer::default()
    };
    n.table(
        get_mut(root, "types", "$")?,
        "$.types",
        true,
        Normalizer::declaration,
    )?;
    n.table(
        get_mut(root, "functions", "$")?,
        "$.functions",
        true,
        |n, v, p| n.function(v, p, Site::Free, ""),
    )?;
    n.table(
        get_mut(root, "classes", "$")?,
        "$.classes",
        true,
        Normalizer::class,
    )?;
    n.table(
        get_mut(root, "callbacks", "$")?,
        "$.callbacks",
        true,
        Normalizer::callback,
    )?;
    n.graph(
        array(get(root, "types"), "$.types")?,
        array(get(root, "callbacks"), "$.callbacks")?,
    )?;
    let mut exports = BTreeSet::new();
    for f in array(get(root, "functions"), "$.functions")? {
        exports.insert(word(obj(f, "$.functions")?, "name"));
    }
    for (i, c) in array(get(root, "classes"), "$.classes")?.iter().enumerate() {
        let class = obj(c, "$.classes")?;
        if *get(class, "pool") == Null {
            check(
                exports.insert(word(class, "name")),
                &field(&at("$.classes", i), "name"),
                "DUPLICATE",
            )?;
        }
    }
    let projection = project(root, n.extended)?;
    for (key, expected) in [
        ("required", &projection.required),
        ("controls", &projection.controls),
    ] {
        let value = if derive_controls {
            Array(expected.iter().cloned().map(Text).collect())
        } else {
            projection_list(get(root, key), expected, &field("$", key), n.sealed)?
        };
        root.insert(key.into(), value);
    }
    for i in 0..projection.controls.len() {
        n.count(&at("$.controls", i))?;
    }
    let mut canonical_body = String::new();
    canonical(&value, &mut canonical_body);
    bound(canonical_body.as_bytes())?;
    let domain = if fast {
        b"bffi.contract.fast-1\0" as &[u8]
    } else {
        DOMAIN
    };
    let mut preimage = Vec::with_capacity(domain.len() + canonical_body.len());
    preimage.extend_from_slice(domain);
    preimage.extend_from_slice(canonical_body.as_bytes());
    let digest = sha256(&preimage);
    let mut hex = String::from("sha256:");
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    let hash_value = Text(hex);
    if let Some(hash) = hash {
        check(hash == hash_value, "$.contractHash", "DIGEST_MISMATCH")?;
    }
    let mut sealed = obj(&value, "$")?.clone();
    sealed.insert("contractHash".into(), hash_value);
    let mut source = String::new();
    canonical(&Object(sealed), &mut source);
    bound(source.as_bytes())?;
    let mut probe = [0; 64];
    probe[..4].copy_from_slice(b"BFF2");
    for (i, v) in versions.iter().enumerate() {
        probe[4 + 4 * i..8 + 4 * i].copy_from_slice(&v.to_le_bytes());
    }
    probe[24..32].copy_from_slice(&projection.mask.to_le_bytes());
    probe[32..].copy_from_slice(&digest);
    Ok(Artifact {
        body: value,
        source,
        canonical_body,
        probe,
        projection,
    })
}

/// Seal a complete author-supplied descriptor. A hash function is supplied by
/// the producer, as with the historical runtime profile.
pub fn seal_fast_descriptor(value: Descriptor, sha256: Sha256) -> Result<Artifact> {
    seal(value, None, sha256, false, true)
}
pub fn seal_descriptor(value: Descriptor, sha256: Sha256) -> Result<Artifact> {
    seal(value, None, sha256, false, false)
}

/// Macro/emitter input. Only optional producer diagnostics are declared by
/// the caller. The checked row projection determines every remaining bit.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ModuleDescriptor {
    pub module: String,
    pub module_id: String,
    pub types: Vec<Descriptor>,
    pub functions: Vec<Descriptor>,
    pub classes: Vec<Descriptor>,
    pub callbacks: Vec<Descriptor>,
    pub registry: bool,
    pub activity: bool,
    pub native_stack: bool,
}

impl ModuleDescriptor {
    pub fn artifact(self, sha256: Sha256) -> Result<Artifact> {
        self.profile_artifact(sha256, false)
    }
    pub fn profile_artifact(self, sha256: Sha256, fast: bool) -> Result<Artifact> {
        let required = [
            (self.registry, "registry"),
            (self.activity, "activity"),
            (self.native_stack, "native-stack"),
        ]
        .into_iter()
        .filter(|(enabled, _)| *enabled)
        .map(|(_, name)| Text(name.into()))
        .collect();
        let body = Object(
            [
                ("abiVersion", Number(2)),
                ("bffi", Number(if fast { 4 } else { 3 })),
                ("wireVersion", Number(if fast { 4 } else { 3 })),
                ("errorVersion", Number(if fast { 3 } else { 2 })),
                (
                    "profile",
                    Text((if fast { "fast-1" } else { "full-1" }).into()),
                ),
                ("module", Text(self.module)),
                ("moduleId", Text(self.module_id)),
                ("types", Array(self.types)),
                ("functions", Array(self.functions)),
                ("classes", Array(self.classes)),
                ("callbacks", Array(self.callbacks)),
                ("required", Array(required)),
                ("controls", Array(Vec::new())),
            ]
            .into_iter()
            .map(|(key, value)| (key.into(), value))
            .collect(),
        );
        seal(body, None, sha256, true, fast)
    }
}

/// Strict source reader, with byte limits before allocation and references
/// validated before hashing.
pub fn parse_contract(source: &[u8], sha256: Sha256) -> Result<Artifact> {
    parse_profile(source, sha256, false)
}
pub fn parse_fast_contract(source: &[u8], sha256: Sha256) -> Result<Artifact> {
    parse_profile(source, sha256, true)
}
fn parse_profile(source: &[u8], sha256: Sha256, fast: bool) -> Result<Artifact> {
    bound(source)?;
    let mut value = parse_json(source)?;
    let Object(root) = &mut value else {
        return Err(error(Stage::Schema, "$", "EXPECTED_OBJECT"));
    };
    let hash = root
        .remove("contractHash")
        .ok_or_else(|| error(Stage::Schema, "$.contractHash", "MISSING_FIELD"))?;
    let artifact = seal(value, Some(hash), sha256, false, fast)?;
    if artifact.source.as_bytes() != source {
        return Err(error(Stage::Parse, "$", "NONCANONICAL_JSON"));
    }
    Ok(artifact)
}

/// Check only the features that full-1 descriptors actually need. Macro
/// callers can use the published diagnostic name to point at their export.
pub fn require_features(artifact: &Artifact) -> Result<()> {
    let bits = artifact.projection.mask;
    for (bit, available, path) in [
        (3, cfg!(feature = "async"), "async"),
        (4, cfg!(feature = "stream"), "stream"),
        (6, cfg!(feature = "class"), "class"),
    ] {
        check(
            bits & (1 << bit) == 0 || available,
            &format!("$.features.{path}"),
            "CAPABILITY_REQUIRED",
        )?;
    }
    let has_js = artifact
        .projection
        .controls
        .iter()
        .any(|c| c == "callback_bind");
    check(
        !has_js || cfg!(all(feature = "callback", feature = "event-loop")),
        "$.features.callback",
        "CAPABILITY_REQUIRED",
    )
}

/// Positional counter fields and error stages, read from the same frozen table
/// used by the Bun projection.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TableNames {
    Snapshot,
    Registry,
    Activity,
    JsActivity,
    ErrorStages,
}

pub fn table_names(table: TableNames) -> Result<Vec<String>> {
    let table = match table {
        TableNames::Snapshot => "snapshot",
        TableNames::Registry => "registry",
        TableNames::Activity => "activity",
        TableNames::JsActivity => "jsActivity",
        TableNames::ErrorStages => "stages",
    };
    let abi = parse_json(ABI_TABLE.as_bytes())?;
    Ok(array(get(obj(&abi, "$.abi")?, table), "$.abi")?
        .iter()
        .map(|v| str_value(v).to_owned())
        .collect())
}
