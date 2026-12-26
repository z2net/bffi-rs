//! Validate user codec boundaries against the sealed Wire 3 declaration.
//! Uses the same reader and scalar checks as the generated codecs.
use super::contract::{Artifact, Descriptor, WIRE_BYTES};
use super::value::{self, Checked, Invalid, Reader, Wire};

pub(crate) struct Shape<'a> {
    types: &'a [Descriptor],
}

pub(super) fn member<'a>(value: &'a Descriptor, key: &str) -> &'a Descriptor {
    if let Descriptor::Object(object) = value {
        &object[key]
    } else {
        unreachable!("sealed descriptor object")
    }
}

pub(super) fn text(value: &Descriptor) -> &str {
    if let Descriptor::Text(text) = value {
        text
    } else {
        unreachable!("sealed text")
    }
}

pub(super) fn list(value: &Descriptor) -> &[Descriptor] {
    if let Descriptor::Array(list) = value {
        list
    } else {
        unreachable!("sealed array")
    }
}

pub(super) fn word<'a>(value: &'a Descriptor, key: &str) -> &'a str {
    text(member(value, key))
}

impl<'a> Shape<'a> {
    pub(crate) fn new(artifact: &'a Artifact) -> Self {
        Self {
            types: list(member(artifact.body(), "types")),
        }
    }

    // For sealed zero-parameter rows the reader still checks the exact
    // RECORD header, depth/node budgets and absence of trailing bytes.
    pub(super) fn empty_args(frame: &[u8]) -> Checked<()> {
        let path = "$.args";
        let mut reader = Reader::new(frame, WIRE_BYTES, path)?;
        reader.record(0, path)?;
        reader.leave();
        reader.finish(path)
    }

    pub(super) fn u32_result(frame: &[u8]) -> Checked<()> {
        let path = "$.result";
        let mut reader = Reader::new(frame, WIRE_BYTES, path)?;
        scalar("u32", false, &mut reader, path)?;
        reader.finish(path)
    }

    pub(crate) fn args(&self, row: &Descriptor, frame: &[u8]) -> Checked<()> {
        let path = "$.args";
        let mut reader = Reader::new(frame, WIRE_BYTES, path)?;
        let params = list(member(row, "params"));
        reader.record(params.len(), path)?;
        for (index, param) in params.iter().enumerate() {
            let path = value::at(path, index);
            let access = word(param, "access");
            self.value(member(param, "type"), &mut reader, &path, access != "value")?;
        }
        reader.leave();
        reader.finish(path)
    }

    pub(super) fn callback_args(&self, row: &Descriptor, frame: &[u8], js: bool) -> Checked<()> {
        let path = "$.args";
        let mut reader = Reader::new(frame, WIRE_BYTES, path)?;
        let params = list(member(row, "params"));
        reader.record(params.len(), path)?;
        for (index, param) in params.iter().enumerate() {
            self.value(
                member(param, "type"),
                &mut reader,
                &value::at(path, index),
                js,
            )?;
        }
        reader.leave();
        reader.finish(path)
    }

    pub(super) fn callback_result(&self, row: &Descriptor, frame: &[u8], js: bool) -> Checked<()> {
        let path = "$.result";
        let mut reader = Reader::new(frame, WIRE_BYTES, path)?;
        self.value(member(row, "result"), &mut reader, path, js)?;
        reader.finish(path)
    }

    pub(crate) fn result(&self, row: &Descriptor, frame: &[u8]) -> Checked<()> {
        self.result_nodes(row, frame, false).map(drop)
    }

    pub(crate) fn result_nodes(
        &self,
        row: &Descriptor,
        frame: &[u8],
        chunk: bool,
    ) -> Checked<usize> {
        let path = "$.result";
        let mut reader = Reader::new(frame, WIRE_BYTES, path)?;
        if chunk {
            reader.in_chunk();
        }
        self.value(member(row, "result"), &mut reader, path, false)?;
        let nodes = reader.nodes();
        reader.finish(path)?;
        Ok(nodes)
    }

    pub(crate) fn failure(&self, row: &Descriptor, failure: &super::error::Failure) -> Checked<()> {
        self.check_failure(row, failure, "failure")
    }

    pub(crate) fn item_failure(
        &self,
        row: &Descriptor,
        failure: &super::error::Failure,
    ) -> Checked<()> {
        self.check_failure(row, failure, "itemFailure")
    }

    fn check_failure(
        &self,
        row: &Descriptor,
        failure: &super::error::Failure,
        field: &str,
    ) -> Checked<()> {
        if failure.bytes.is_empty() {
            return Ok(());
        }
        let path = "$.error";
        let mut reader = Reader::new(&failure.bytes, super::error::MAX_ERROR, path)?;
        reader.take(12, path)?;
        reader.record(10, path)?;
        let code = u64::read(&mut reader, path)?;
        if reader.text(false, path)? != "typed" {
            return Ok(());
        }

        let binding = member(row, field);
        let family = reader.text(false, path)?;
        let name = reader.text(false, path)?;
        reader.text(false, path)?;
        if matches!(binding, Descriptor::Null)
            || word(binding, "kind") != "family"
            || word(binding, "id") != family
            || code != u64::from(failure.code)
        {
            return Err(Invalid::shape(path, "wrong typed E2 family or status"));
        }
        let family = self.declaration(family, path)?;
        let variant = list(member(family, "variants")).iter().find(|variant| {
            word(variant, "name") == name
                && matches!(member(variant, "code"), Descriptor::Number(expected) if u64::from(*expected) == code)
        }).ok_or_else(|| Invalid::shape(path, "wrong typed E2 variant"))?;
        let fields = list(member(variant, "fields"));
        let path = "$.error.payload";
        reader.record(fields.len(), path)?;
        self.fields(fields, &mut reader, path)
    }

    fn declaration(&self, id: &str, path: &str) -> Checked<&'a Descriptor> {
        let index = self
            .types
            .binary_search_by(|ty| word(ty, "id").cmp(id))
            .map_err(|_| Invalid::shape(path, "unknown declaration"))?;
        Ok(&self.types[index])
    }

    fn fields(&self, fields: &[Descriptor], reader: &mut Reader<'_>, path: &str) -> Checked<()> {
        for field in fields {
            let path = format!("{path}.{}", word(field, "name"));
            self.value(member(field, "type"), reader, &path, false)?;
        }
        Ok(())
    }

    fn named(&self, id: &str, reader: &mut Reader<'_>, path: &str) -> Checked<()> {
        let ty = self.declaration(id, path)?;
        if word(ty, "kind") == "record" {
            let fields = list(member(ty, "fields"));
            reader.record(fields.len(), path)?;
            self.fields(fields, reader, path)?;
            reader.leave();
        } else {
            let variants = list(member(ty, "variants"));
            let payload = variants
                .iter()
                .any(|variant| !list(member(variant, "fields")).is_empty());
            let count = if payload {
                reader.container(7, 1, path)?
            } else {
                0
            };
            let name = reader.text(false, path)?;
            let variant = variants
                .iter()
                .find(|variant| word(variant, "name") == name)
                .ok_or_else(|| Invalid::shape(path, "unknown enum variant"))?;
            if payload {
                let fields = list(member(variant, "fields"));
                value::exact(count, fields.len() + 1, path)?;
                self.fields(fields, reader, path)?;
                reader.leave();
            }
        }
        Ok(())
    }

    fn value(
        &self,
        ty: &Descriptor,
        reader: &mut Reader<'_>,
        path: &str,
        cstring: bool,
    ) -> Checked<()> {
        match word(ty, "kind") {
            "unit" => <()>::read(reader, path),
            "wire" => value::structural(reader, path, false),
            "scalar" => scalar(word(ty, "repr"), false, reader, path),
            "nonzero" => {
                reader.tag(value::NONZERO, path)?;
                scalar(word(ty, "repr"), true, reader, path)
            }
            "utf8" => reader.text(cstring, path).map(drop),
            "bytes" => reader.block(6, path).map(drop),
            "duration" => std::time::Duration::read(reader, path).map(drop),
            "handle" => reader.callback_ticket(path).map(drop),
            "ref" => self.named(word(ty, "id"), reader, path),
            "option" if reader.peek() == Some(0) => <()>::read(reader, path),
            "option" => self.value(member(ty, "item"), reader, path, cstring),
            "tuple" => {
                let items = list(member(ty, "items"));
                value::exact(reader.container(value::TUPLE, 1, path)?, items.len(), path)?;
                for (index, item) in items.iter().enumerate() {
                    self.value(item, reader, &value::at(path, index), false)?;
                }
                reader.leave();
                Ok(())
            }
            kind @ ("seq" | "fixed" | "map" | "set") => {
                let (tag, stride) = match kind {
                    "seq" => (8, 1),
                    "fixed" => (value::FIXED, 1),
                    "map" => (value::MAP, 2),
                    _ => (value::SET, 1),
                };
                let count = reader.container(tag, stride, path)?;
                if kind == "fixed" {
                    let Descriptor::Number(expected) = member(ty, "n") else {
                        unreachable!("sealed fixed length")
                    };
                    value::exact(count, *expected as usize, path)?;
                }
                let item = member(ty, if kind == "map" { "key" } else { "item" });
                let mut previous = None;
                for index in 0..count {
                    let path = value::at(path, index);
                    let remaining = reader.remaining();
                    self.value(item, reader, &path, false)?;
                    if matches!(kind, "map" | "set") {
                        let key = &remaining[..remaining.len() - reader.remaining().len()];
                        if previous.is_some_and(|previous: &[u8]| previous >= key) {
                            return Err(Invalid::shape(&path, "unordered or duplicate key"));
                        }
                        previous = Some(key);
                    }
                    if kind == "map" {
                        self.value(member(ty, "value"), reader, &path, false)?;
                    }
                }
                reader.leave();
                Ok(())
            }
            _ => Err(Invalid::shape(path, "unexpected application value shape")),
        }
    }
}

fn scalar(repr: &str, nonzero: bool, reader: &mut Reader<'_>, path: &str) -> Checked<()> {
    macro_rules! integers {
        ($($repr:literal => $ty:ty),+ $(,)?) => {
            match repr {
                $($repr => {
                    let value = <$ty>::read(reader, path)?;
                    if nonzero && value == 0 {
                        return Err(Invalid::bound(path, "nonzero", 1));
                    }
                    Ok(())
                })+
                "bool" => bool::read(reader, path).map(drop),
                "f32" => f32::read(reader, path).map(drop),
                "f64" => f64::read(reader, path).map(drop),
                _ => Err(Invalid::shape(path, "unexpected scalar representation")),
            }
        };
    }
    integers!("i8" => i8, "i16" => i16, "i32" => i32, "i64" => i64,
        "u8" => u8, "u16" => u16, "u32" => u32, "u64" => u64)
}
