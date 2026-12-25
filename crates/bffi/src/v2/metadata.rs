//! The bounded-1 subset. Each binding and its shim come from one macro row.
use crate::dts::{
    AbiPrim,
    v2::{Declaration, Signature, Wire},
};

// The shim and producer type bounds fix this signature. Never reconstruct
// it from v1 names. Reuse the exact same logical type encoder as static IR.
const LOOKUP: Signature = Signature {
    params: &[Wire::Scalar(AbiPrim::U64)],
    result: Wire::Scalar(AbiPrim::U32),
    fallible: true,
};

#[derive(Clone, Copy)]
#[doc(hidden)]
pub enum Mode {
    Sync,
    Task,
    Stream,
}

#[doc(hidden)]
pub struct Profile {
    pub module: &'static str,
    pub family: &'static str,
    pub error: Declaration,
    pub calls: &'static [(&'static str, Mode)],
    pub sha256: fn(&[u8]) -> [u8; 32],
}

pub(crate) struct Artifact {
    pub json: String,
    pub probe: [u8; 64],
}

fn id(s: &str) -> Result<&str, &'static str> {
    if s.is_empty()
        || s.len() > 128
        || !s
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return Err("unsupported identifier");
    }
    Ok(s)
}

impl Profile {
    pub(crate) fn artifact(&self) -> Result<Artifact, &'static str> {
        let module = id(self.module)?;
        let family = id(self.family)?;
        let Declaration::Error(error, fields) = self.error else {
            return Err("expected error evidence");
        };
        let e = id(error.js_name)?;
        // Static upper bounds before building any rows. Even all maximal names
        // and all payloads together fit the JSON, declaration and field budgets.
        if self.calls.is_empty()
            || self.calls.len() > 1024
            || error.variants.is_empty()
            || error.variants.len() > 256
            || fields.len() != error.variants.len()
        {
            return Err("unsupported declaration count");
        }
        let input = crate::build::loader_json::v2::wire(LOOKUP.params[0], "id", 0)
            .map_err(|_| "unsupported input")?;
        let output = crate::build::loader_json::v2::wire(LOOKUP.result, "result", 0)
            .map_err(|_| "unsupported result")?;
        let mut variants = Vec::new();
        let mut codes = std::collections::HashSet::new();
        for (v, types) in error.variants.iter().zip(fields) {
            let n = id(v.name)?;
            let code = v.code;
            if !(4096..=65535).contains(&code)
                || !codes.insert(code)
                || types.len() != v.fields.len()
                || types.len() > 16
            {
                return Err("unsupported error variant");
            }
            let mut payload = Vec::new();
            for (f, t) in v.fields.iter().zip(*types) {
                if !matches!(t, Wire::Scalar(AbiPrim::U64)) {
                    return Err("expected u64 error field");
                }
                let k = id(f.name)?;
                payload.push(format!(r#"{{"id":"{k}","name":"{k}","type":{input}}}"#));
            }
            let payload = payload.join(",");
            variants.push((
                n,
                format!(r#"{{"code":{code},"fields":[{payload}],"id":"{n}","name":"{n}"}}"#),
            ));
        }
        variants.sort_by_key(|v| v.0);
        let variants = variants
            .into_iter()
            .map(|(_, s)| s)
            .collect::<Vec<_>>()
            .join(",");
        let mut functions = Vec::new();
        let mut caps = 7_u64;
        for &(name, mode) in self.calls {
            let n = id(name)?;
            if n.len() > 120 || !n.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
                return Err("invalid export");
            }
            let (mode, abi, out, resource) = match mode {
                Mode::Sync => ("sync", "u32", "u32", "null"),
                Mode::Task => {
                    caps |= 8;
                    (
                        "task",
                        "task",
                        "handle",
                        r#"{"classId":null,"kind":"task","owner":"caller","release":"attach-or-discard"}"#,
                    )
                }
                Mode::Stream => {
                    caps |= 48;
                    (
                        "stream",
                        "stream",
                        "handle",
                        r#"{"classId":null,"kind":"stream","owner":"caller","release":"drop-or-terminal"}"#,
                    )
                }
            };
            let items = if mode == "stream" {
                format!(r#""{e}""#)
            } else {
                String::new()
            };
            let function = format!(
                r#"{{"failures":["{e}"],"id":"{n}","itemFailures":[{items}],"mode":"{mode}","name":"{n}","params":[{{"abi":"u64","access":"value","id":"id","name":"id","type":{input}}}],"result":{{"abi":"{abi}","out":"{out}","resource":{resource},"type":{output}}},"symbol":"bffi_v2_{n}"}}"#
            );
            functions.push((n, function));
        }
        functions.sort_by_key(|v| v.0);
        if functions.windows(2).any(|w| w[0].0 == w[1].0) {
            return Err("duplicate export");
        }
        let functions = functions
            .into_iter()
            .map(|(_, s)| s)
            .collect::<Vec<_>>()
            .join(",");
        let required = required(caps);
        let head = r#"{"abiVersion":2,"bffi":2,"classes":[],"#;
        let tail = format!(
            r#""errorVersion":1,"functions":[{functions}],"module":"{module}","moduleId":"{family}","profile":"bounded-1","required":["{required}"],"types":[{{"id":"{e}","kind":"error","name":"{e}","variants":[{variants}]}}],"wireVersion":2}}"#
        );
        Ok(sign(head, &tail, caps, self.sha256))
    }
}
fn sign(head: &str, tail: &str, caps: u64, sha256: fn(&[u8]) -> [u8; 32]) -> Artifact {
    let digest = sha256(format!("bffi.contract.v2\0{head}{tail}").as_bytes());
    let hash = digest
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .concat();
    let json = format!(r#"{head}"contractHash":"sha256:{hash}",{tail}"#);
    let mut probe = [0; 64];
    probe[..4].copy_from_slice(b"BFF2");
    for (slot, v) in probe[4..24]
        .as_chunks_mut::<4>()
        .0
        .iter_mut()
        .zip([2u32, 2, 2, 1, 1])
    {
        slot.copy_from_slice(&v.to_le_bytes())
    }
    probe[24..32].copy_from_slice(&caps.to_le_bytes());
    probe[32..].copy_from_slice(&digest);
    Artifact { json, probe }
}

use crate::{build::loader_json as json, dts::v2::Function};

#[doc(hidden)]
#[derive(Clone, Copy)]
pub struct Binding {
    pub id: &'static str,
    pub function: Function,
    pub mode: &'static str,
    pub failure: Option<super::FamilyDef>,
    pub item: Option<super::FamilyDef>,
}
#[doc(hidden)]
pub type ClassBinding = (crate::dts::v2::Class, &'static [Option<super::FamilyDef>]);
#[doc(hidden)]
pub struct SyncProfile {
    pub classes: &'static [ClassBinding],
    pub delivery: bool,
    pub module: &'static str,
    pub family: &'static str,
    pub calls: &'static [Binding],
    pub types: &'static [(&'static str, Declaration)],
    pub sha256: fn(&[u8]) -> [u8; 32],
}

impl SyncProfile {
    pub fn manifest(&self) -> Result<String, &'static str> {
        Ok(self.artifact()?.json)
    }

    /// # Safety
    /// Output must be writable for capacity bytes.
    pub unsafe fn probe(&self, out: *mut u8, capacity: u32) -> u32 {
        if out.is_null() {
            return 9;
        }
        if capacity < 64 {
            return 10;
        }
        crate::core::catch_panic(|| {
            let Ok(a) = self.artifact() else { return 11 };
            // SAFETY: size checked and source is a local array.
            unsafe { out.copy_from_nonoverlapping(a.probe.as_ptr(), 64) };
            0
        })
        .unwrap_or(2)
    }
    fn artifact(&self) -> Result<Artifact, &'static str> {
        let module = id(self.module)?;
        let family = id(self.family)?;
        if (self.calls.is_empty() && self.classes.is_empty())
            || self.calls.len() > 1024
            || self.types.len() > 1024
        {
            return Err("unsupported declaration count");
        }
        let mut names = std::collections::HashSet::new();
        let mut functions = std::collections::BTreeMap::new();
        let mut types = std::collections::BTreeMap::new();
        let mut remaining = 8usize << 20;
        let mut entries = 0usize;
        let mut ids = std::collections::BTreeMap::new();
        for &(key, d) in self.types {
            let name = match d {
                Declaration::Record(r, _) => r.js_name,
                Declaration::Enum(e, _) => e.js_name,
                _ => return Err("bind errors through function signatures"),
            };
            if ids.insert(name, id(key)?).is_some() {
                return Err("duplicate public type name");
            }
        }
        let mut caps = 7;
        if self.classes.len() > 1024 || (!self.classes.is_empty() && !self.delivery) {
            return Err("classes require owner delivery");
        }
        for &((c, _, _), errors) in self.classes {
            if c.fields.len() > 1024 || c.methods.len() > 1024 || errors.len() != c.methods.len() {
                return Err("invalid class evidence");
            }
            entries += c.fields.len() + c.methods.len() + 1;
            if entries > 8192 {
                return Err("metadata limit");
            }
        }
        let mut declarations = self.types.to_vec();
        let mut families = std::collections::BTreeMap::new();
        for f in self
            .calls
            .iter()
            .flat_map(|b| [b.failure, b.item])
            .chain(
                self.classes
                    .iter()
                    .flat_map(|(_, errors)| errors.iter().copied()),
            )
            .flatten()
        {
            let Declaration::Error(e, vs) = f.declaration else {
                return Err("missing family evidence");
            };
            if vs.is_empty()
                || vs.len() > 256
                || vs.len() != e.variants.len()
                || vs.iter().any(|a| {
                    a.len() > 16
                        || a.iter().any(|t| {
                            !matches!(t, Wire::Scalar(_) | Wire::Bytes | Wire::Utf8 | Wire::Ref(_))
                        })
                })
            {
                return Err("unsupported error payload");
            }
            let mut codes = std::collections::HashSet::new();
            if e.variants
                .iter()
                .any(|v| !(4096..=65535).contains(&v.code) || !codes.insert(v.code))
                || vs.iter().map(|v| 1 + v.len()).sum::<usize>() > 1024
            {
                return Err("invalid family variants");
            }
            let name = id(e.js_name)?;
            let key = id(f.id)?;
            if let Some(old) = ids.insert(name, key) {
                if old != key || !families.contains_key(name) {
                    return Err("conflicting family name");
                }
            } else {
                declarations.push((key, f.declaration));
            }
            let (_, body) =
                json::v2::declaration(f.declaration, Some(&ids)).map_err(|_| "invalid family")?;
            if let Some(old) = families.get(name) {
                if old != &body {
                    return Err("conflicting family definition");
                }
            } else {
                remaining = remaining.checked_sub(body.len()).ok_or("metadata limit")?;
                families.insert(name, body);
            }
        }
        if declarations.len() > 1024 {
            return Err("metadata limit");
        }
        for &(_, d) in &declarations {
            let n = match d {
                Declaration::Record(_, fields) => fields.len(),
                Declaration::Enum(_, vs) => vs.iter().map(|v| v.len() + 1).sum(),
                Declaration::Error(_, vs) => vs.iter().map(|v| v.len() + 1).sum(),
            };
            entries += n;
            if n > 1024 || entries > 8192 {
                return Err("metadata limit");
            }
            let (key, s) = if let Declaration::Error(e, _) = d {
                (
                    ids[e.js_name],
                    families.remove(e.js_name).ok_or("missing family")?,
                )
            } else {
                let pair =
                    json::v2::declaration(d, Some(&ids)).map_err(|_| "invalid declaration")?;
                remaining = remaining
                    .checked_sub(pair.1.len())
                    .ok_or("metadata limit")?;
                pair
            };
            if types.insert(key, s).is_some() {
                return Err("duplicate type");
            }
        }
        let mut render = |Binding {
                              id: key,
                              function: (f, s),
                              mode,
                              failure,
                              item,
                          }: Binding,
                          class: Option<(&str, bool)>|
         -> Result<String, &'static str> {
            let push = mode == "push";
            let mode = if push { "stream" } else { mode };
            let label = |f: Option<super::FamilyDef>| {
                f.map_or_else(String::new, |e| format!(r#""{}""#, e.id))
            };
            let failures = label(failure);
            let items = label(item);
            let key = id(key)?;
            let name = id(f.js_name)?;
            if name.len() > 112
                || (class.is_none() && !names.insert(name))
                || (mode != "sync" && !self.delivery)
                || (mode == "stream" && matches!(name, "next" | "drop" | "set_wake"))
                || s.fallible != failure.is_some()
                || (mode == "stream") != item.is_some()
                || s.params.len() != f.params.len()
                || s.params.len() != f.abi.params.len()
                || s.params.len() > 16
            {
                return Err("unsupported signature");
            }
            entries += s.params.len();
            if entries > 8192 {
                return Err("metadata limit");
            }
            let mut params = Vec::new();
            let mut keys = std::collections::HashSet::new();
            for ((p, w), a) in f.params.iter().zip(s.params).zip(f.abi.params) {
                let n = id(p.name)?;
                if !keys.insert(n) {
                    return Err("duplicate parameter");
                }
                let abi = a.as_str();
                let access = match abi {
                    "cstring" | "ptr_len" if mode == "task" => "copy-before-return",
                    "cstring" | "ptr_len" | "opt_ptr_len" => "borrow-call",
                    _ => "value",
                };
                let t = json::v2::wire_for(*w, n, 0, Some(&ids))
                    .map_err(|_| "missing parameter evidence")?;
                params.push(format!(
                    r#"{{"abi":"{abi}","access":"{access}","id":"{n}","name":"{n}","type":{t}}}"#
                ))
            }
            let params = params.join(",");
            let abi = json::ret_abi_str(f.ret, &f.abi);
            let out = f
                .abi
                .out
                .map_or_else(|| "null".to_string(), |a| format!(r#""{}""#, a.as_str()));
            let resource = if abi == "buffer" {
                r#"{"classId":null,"kind":"buffer","owner":"caller","release":"types-free"}"#
            } else {
                "null"
            };
            let (abi, out, resource) = match mode {
                "sync" => (abi, out, resource),
                "task" if s.fallible => {
                    caps |= 8;
                    (
                        "task",
                        r#""handle""#.into(),
                        r#"{"classId":null,"kind":"task","owner":"caller","release":"attach-or-discard"}"#,
                    )
                }
                "stream" if s.fallible => {
                    caps |= 48;
                    (
                        "stream",
                        r#""handle""#.into(),
                        r#"{"classId":null,"kind":"stream","owner":"caller","release":"drop-or-terminal"}"#,
                    )
                }
                _ => return Err("unsupported mode"),
            };
            let t = json::v2::wire_for(s.result, "result", 0, Some(&ids))
                .map_err(|_| "missing result evidence")?;
            let owned;
            let resource = if let Some((class, true)) = class {
                owned = format!(
                    r#"{{"classId":"{class}","kind":"instance","owner":"caller","release":"class-release"}}"#
                );
                &owned
            } else {
                resource
            };
            let symbol = if class.is_some() {
                id(f.export_name)?.to_owned()
            } else if push {
                format!("bffi_owner1_call_push_{name}")
            } else {
                format!("bffi_v2_{mode}_{name}")
            };
            let row = format!(
                r#"{{"failures":[{failures}],"id":"{key}","itemFailures":[{items}],"mode":"{mode}","name":"{name}","params":[{params}],"result":{{"abi":"{abi}","out":{out},"resource":{resource},"type":{t}}},"symbol":"{symbol}"}}"#
            );
            remaining = remaining.checked_sub(row.len()).ok_or("metadata limit")?;
            Ok(row)
        };
        for &f in self.calls {
            let row = render(f, None)?;
            if functions.insert(f.id, row).is_some() {
                return Err("duplicate binding");
            }
        }
        let mut classes = std::collections::BTreeMap::new();
        for &((c, ctor, signatures), errors) in self.classes {
            let n = id(c.js_name)?;
            if n.len() > 88 || errors.len() != signatures.len() {
                return Err("invalid class evidence");
            }
            let mut member = |m: crate::dts::MethodDef, s, failure, is_ctor| {
                let f = crate::dts::FunctionDef {
                    js_name: m.js_name,
                    export_name: m.export_name,
                    docs: m.docs,
                    params: m.params,
                    ret: m.ret,
                    abi: m.abi,
                };
                render(
                    Binding {
                        id: m.js_name,
                        function: (f, s),
                        mode: if json::ret_abi_str(m.ret, &m.abi) == "task" {
                            "task"
                        } else {
                            "sync"
                        },
                        failure,
                        item: None,
                    },
                    Some((n, is_ctor)),
                )
            };
            let constructor = member(c.constructor, ctor, None, true)?;
            let mut methods = std::collections::BTreeMap::new();
            for ((&m, &s), &e) in c.methods.iter().zip(signatures).zip(errors) {
                methods.insert(m.js_name, member(m, s, e, false)?);
            }
            let mut fields = std::collections::BTreeMap::new();
            for f in c.fields {
                let key = id(f.js_name)?;
                if methods.contains_key(key)
                    || matches!(key, "then" | "release" | "constructor" | "__proto__")
                {
                    return Err("reserved class member");
                }
                let crate::dts::AbiOut::Prim(p) = f.out else {
                    return Err("unsupported getter");
                };
                let out = p.as_str();
                let ty = json::v2::wire_for(Wire::Scalar(p), key, 0, None)
                    .map_err(|_| "invalid getter")?;
                let symbol = id(f.export_name)?;
                fields.insert(key,format!(r#"{{"id":"{key}","name":"{key}","out":"{out}","symbol":"{symbol}","type":{ty}}}"#));
            }
            let release = id(c.release_export)?;
            let fields = fields.into_values().collect::<Vec<_>>().join(",");
            let methods = methods.into_values().collect::<Vec<_>>().join(",");
            let row = format!(
                r#"{{"constructor":{constructor},"fields":[{fields}],"id":"{n}","methods":[{methods}],"name":"{n}","release":"{release}"}}"#
            );
            if classes.insert(n, row).is_some() {
                return Err("duplicate class");
            }
        }
        if !classes.is_empty() {
            caps |= 64;
        }
        let classes = classes.into_values().collect::<Vec<_>>().join(",");
        if remaining < 2048 + types.len() + functions.len() {
            return Err("metadata limit");
        }
        let functions = functions.into_values().collect::<Vec<_>>().join(",");
        let types = types.into_values().collect::<Vec<_>>().join(",");
        let required = required(caps);
        let head = format!(r#"{{"abiVersion":2,"bffi":2,"classes":[{classes}],"#);
        if head.len() + functions.len() + types.len() > (8usize << 20) - 2048 {
            return Err("metadata limit");
        }
        let tail = format!(
            r#""errorVersion":1,"functions":[{functions}],"module":"{module}","moduleId":"{family}","profile":"bounded-1","required":["{required}"],"types":[{types}],"wireVersion":2}}"#
        );
        Ok(sign(&head, &tail, caps, self.sha256))
    }
}

fn required(caps: u64) -> String {
    let mut required = vec!["bounded", "error-frame", "typed-wire"];
    if caps & 8 != 0 {
        required.push("async")
    }
    if caps & 16 != 0 {
        required.extend(["stream", "wake-revoke"])
    }
    if caps & 64 != 0 {
        required.push("classes")
    }
    required.sort_unstable();
    required.join("\",\"")
}
