//! Canonical, unsigned metadata for the experimental static profile.
//! Finish with Bun's sealContractV2 for graph validation and the SHA-256 digest.
//! The body is not a loader manifest.
use crate::dts::{AbiOut, AbiSig, ParamDef, RecordFieldDef, TsType, v2::*};

type Json = Result<String, String>;

fn id(value: &str) -> Result<&str, String> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return Err(format!("invalid contract identifier {value:?}"));
    }
    Ok(value)
}

// All dynamic strings are checked ASCII identifiers or closed ABI names.
pub(crate) fn wire(t: Wire, path: &str, depth: u8) -> Json {
    wire_for(t, path, depth, None)
}

type Ids = std::collections::BTreeMap<&'static str, &'static str>;
fn identity(name: &'static str, ids: Option<&Ids>) -> Result<&'static str, String> {
    match ids {
        Some(table) => table
            .get(name)
            .copied()
            .ok_or_else(|| format!("unresolved type {name}")),
        None => Ok(name),
    }
}
fn public_name(name: &str, ids: Option<&Ids>) -> String {
    if ids.is_some() {
        format!(r#","name":"{name}""#)
    } else {
        String::new()
    }
}

pub(crate) fn wire_for(t: Wire, path: &str, depth: u8, ids: Option<&Ids>) -> Json {
    if depth > 2 {
        return Err(format!("{path}: unsupported nesting"));
    }
    Ok(match t {
        Wire::Unknown => return Err(format!("{path}: UNKNOWN_EVIDENCE")),
        Wire::Scalar(p) => format!(r#"{{"kind":"scalar","repr":"{}"}}"#, p.as_str()),
        Wire::Utf8 => r#"{"kind":"utf8"}"#.into(),
        Wire::Bytes => r#"{"kind":"bytes"}"#.into(),
        Wire::Unit => r#"{"kind":"unit"}"#.into(),
        Wire::Ref(n) => {
            format!(r#"{{"id":"{}","kind":"ref"}}"#, id(identity(n, ids)?)?)
        }
        Wire::Option(inner) | Wire::Seq(inner) => {
            let kind = if matches!(t, Wire::Option(_)) {
                "option"
            } else {
                "seq"
            };
            let item = wire_for(*inner, &format!("{path}.item"), depth + 1, ids)?;
            format!(r#"{{"item":{item},"kind":"{kind}"}}"#)
        }
    })
}

fn aligned(path: &str, a: usize, b: usize) -> Result<(), String> {
    if a != b {
        return Err(format!(
            "{path}: UNKNOWN_EVIDENCE expected {a} entries, got {b}"
        ));
    }
    Ok(())
}

// Direct named uses can be aliases. Require their existing public descriptor
// to agree with the captured name, without parsing a rendered TS string.
fn check_name(path: &str, t: Wire, existing: TsType) -> Result<(), String> {
    if let Wire::Ref(id) = t
        && let TsType::Record(name) | TsType::Enum(name) = existing
        && id != name
    {
        return Err(format!("{path}: UNKNOWN_EVIDENCE for alias {id} of {name}"));
    }
    Ok(())
}

fn fields(path: &str, defs: &[RecordFieldDef], types: &[Wire], ids: Option<&Ids>) -> Json {
    aligned(path, defs.len(), types.len())?;
    let mut rows = Vec::new();
    for (field, t) in defs.iter().zip(types) {
        let n = id(field.name)?;
        let at = format!("{path}.{n}");
        check_name(&at, *t, field.ty)?;
        let ty = wire_for(*t, &at, 0, ids)?;
        let label = public_name(n, ids);
        rows.push(format!(r#"{{"id":"{n}"{label},"type":{ty}}}"#));
    }
    Ok(rows.join(","))
}

fn sorted(mut rows: Vec<(&str, String)>) -> Json {
    rows.sort_unstable_by_key(|r| r.0);
    let mut previous = None;
    let mut out = Vec::new();
    for (n, row) in rows {
        if previous == Some(n) {
            return Err(format!("duplicate id {n}"));
        }
        previous = Some(n);
        out.push(row);
    }
    Ok(out.join(","))
}

pub(crate) fn declaration(
    d: Declaration,
    ids: Option<&Ids>,
) -> Result<(&'static str, String), String> {
    let (name, kind, variants, types) = match d {
        Declaration::Record(r, types) => {
            let n = id(r.js_name)?;
            let key = identity(n, ids)?;
            let label = public_name(n, ids);
            let body = fields(n, r.fields, types, ids)?;
            return Ok((
                key,
                format!(r#"{{"fields":[{body}],"id":"{key}","kind":"record"{label}}}"#),
            ));
        }
        Declaration::Enum(e, types) => (
            e.js_name,
            "enum",
            e.variants
                .iter()
                .map(|v| (v.name, v.fields, None))
                .collect::<Vec<_>>(),
            types,
        ),
        Declaration::Error(e, types) => (
            e.js_name,
            "error",
            e.variants
                .iter()
                .map(|v| (v.name, v.fields, Some(v.code)))
                .collect(),
            types,
        ),
    };
    id(name)?;
    aligned(name, variants.len(), types.len())?;
    let mut rows = Vec::new();
    for ((n, defs, code), ts) in variants.into_iter().zip(types) {
        id(n)?;
        let body = fields(&format!("{name}.{n}"), defs, ts, ids)?;
        let label = public_name(n, ids);
        let prefix = code.map_or_else(String::new, |c| format!(r#""code":{c},"#));
        rows.push((
            n,
            format!(r#"{{{prefix}"fields":[{body}],"id":"{n}"{label}}}"#),
        ));
    }
    let body = sorted(rows)?;
    let key = identity(name, ids)?;
    let label = public_name(name, ids);
    Ok((
        key,
        format!(r#"{{"id":"{key}","kind":"{kind}"{label},"variants":[{body}]}}"#),
    ))
}

fn function(
    n: &str,
    symbol: &str,
    params: &[ParamDef],
    ret: TsType,
    abi: &AbiSig,
    s: Signature,
    class: Option<&str>,
) -> Json {
    id(n)?;
    id(symbol)?;
    aligned(symbol, params.len(), s.params.len())?;
    aligned(symbol, params.len(), abi.params.len())?;
    let transport = super::ret_abi_str(ret, abi);
    let mode = match transport {
        "task" | "stream" => transport,
        _ => "sync",
    };
    let mut rows = Vec::new();
    for ((p, t), slot) in params.iter().zip(s.params).zip(abi.params) {
        let name = id(p.name)?;
        let at = format!("{symbol}.params.{name}");
        check_name(&at, *t, p.ty)?;
        let ty = wire(*t, &at, 0)?;
        let a = slot.as_str();
        let access = match a {
            "cstring" | "ptr_len" | "opt_ptr_len" if mode == "task" => "copy-before-return",
            "cstring" | "ptr_len" | "opt_ptr_len" => "borrow-call",
            _ => "value",
        };
        rows.push(format!(
            r#"{{"abi":"{a}","access":"{access}","id":"{name}","type":{ty}}}"#
        ))
    }
    let args = rows.join(",");
    let out = abi
        .out
        .map_or_else(|| "null".into(), |a| format!(r#""{}""#, a.as_str()));
    let resource = match (transport, class) {
        ("handle", Some(c)) => format!(r#"{{"classId":"{}","kind":"instance"}}"#, id(c)?),
        ("handle", None) => return Err(format!("{symbol}: UNKNOWN_EVIDENCE for handle")),
        ("buffer" | "task" | "stream", _) => format!(r#"{{"kind":"{transport}"}}"#),
        _ => "null".into(),
    };
    let at = format!("{symbol}.result");
    check_name(&at, s.result, ret)?;
    let result = wire(s.result, &at, 0)?;
    let fallible = s.fallible;
    Ok(format!(
        r#"{{"fallible":{fallible},"id":"{n}","mode":"{mode}","params":[{args}],"result":{{"abi":"{transport}","out":{out},"resource":{resource},"type":{result}}},"symbol":"{symbol}"}}"#
    ))
}

fn class((c, ctor, methods): Class) -> Json {
    let n = id(c.js_name)?;
    let release = id(c.release_export)?;
    aligned(n, c.methods.len(), methods.len())?;
    let m = c.constructor;
    let constructor = function(
        m.js_name,
        m.export_name,
        m.params,
        m.ret,
        &m.abi,
        ctor,
        Some(n),
    )?;
    let mut rows = Vec::new();
    for (m, s) in c.methods.iter().zip(methods) {
        rows.push((
            m.js_name,
            function(m.js_name, m.export_name, m.params, m.ret, &m.abi, *s, None)?,
        ))
    }
    let methods = sorted(rows)?;
    let mut getters = Vec::new();
    for f in c.fields {
        let name = id(f.js_name)?;
        let symbol = id(f.export_name)?;
        let AbiOut::Prim(p) = f.out else {
            return Err(format!("{symbol}: UNKNOWN_EVIDENCE for getter"));
        };
        let out = p.as_str();
        getters.push((
            name,
            format!(r#"{{"id":"{name}","out":"{out}","symbol":"{symbol}"}}"#),
        ));
    }
    let fields = sorted(getters)?;
    Ok(format!(
        r#"{{"constructor":{constructor},"fields":[{fields}],"id":"{n}","methods":[{methods}],"release":"{release}"}}"#
    ))
}

/// Produce the canonical preimage body from paired macro descriptors.
/// # Errors
/// Reports missing evidence, arity mismatches and invalid identifiers.
/// Cross-references and semantic constraints are checked at sealing time.
pub fn contract_body(contract: &Contract<'_>) -> Json {
    let version = super::super::abi::BFFI_ABI_VERSION;
    let module = id(contract.module)?;
    let family = id(contract.module_id)?;
    let mut fns = Vec::new();
    for (f, s) in contract.functions {
        fns.push((
            f.js_name,
            function(f.js_name, f.export_name, f.params, f.ret, &f.abi, *s, None)?,
        ));
    }
    let functions = sorted(fns)?;
    let types = sorted(
        contract
            .types
            .iter()
            .copied()
            .map(|d| declaration(d, None))
            .collect::<Result<_, _>>()?,
    )?;
    let mut classes = Vec::new();
    for &c in contract.classes {
        classes.push((c.0.js_name, class(c)?));
    }
    let classes = sorted(classes)?;
    Ok(format!(
        r#"{{"bffi":2,"classes":[{classes}],"functions":[{functions}],"module":"{module}","moduleId":"{family}","profile":"experimental-static-1","sourceAbiVersion":{version},"types":[{types}]}}"#
    ))
}
