use bffi::full::contract::{Descriptor, Entry, ModuleDescriptor, parse_contract, seal_descriptor};
use sha2::{Digest, Sha256};

const TABLE: &str = include_str!("../../../../src/codegen/full-1-abi.json");
const EMPTY: &str = include_str!("../../full-1/empty.json");
const MIXED: &str = include_str!("../../full-1/mixed.json");
const OBJECTS: &str = include_str!("../../full-1/objects.json");

fn sha256(input: &[u8]) -> [u8; 32] {
    Sha256::digest(input).into()
}

// Fixture strings are restricted to compact ASCII JSON. The outer fixture
// adds only quotes when embedding each sealed source.
fn fixture_string(fixture: &str, name: &str) -> String {
    let prefix = format!("  \"{name}\": \"");
    fixture.lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .unwrap()
        .strip_suffix("\",")
        .unwrap()
        .replace("\\\"", "\"")
}

#[test]
fn rust_descriptor_and_checked_reader_match_shared_fixture() {
    assert_eq!(TABLE, bffi::full::contract::ABI_TABLE);
    let empty = ModuleDescriptor {
        module: "empty".into(),
        module_id: "fixtures.empty".into(),
        ..ModuleDescriptor::default()
    }.artifact(sha256).unwrap();
    assert_eq!(empty.source(), fixture_string(EMPTY, "source"));
    for fixture in [EMPTY, MIXED, OBJECTS] {
        let source = fixture_string(fixture, "source");
        let parsed = parse_contract(source.as_bytes(), sha256).unwrap();
        let probe = fixture_string(fixture, "probe");
        let probe: Vec<u8> = probe.as_bytes().chunks_exact(2)
            .map(|chunk| u8::from_str_radix(std::str::from_utf8(chunk).unwrap(), 16).unwrap())
            .collect();
        assert_eq!(parsed.probe().as_slice(), probe);
        assert_eq!(parsed, seal_descriptor(parsed.body().clone(), sha256).unwrap());
        for (i,row) in parsed.projection().rows.iter().enumerate() {
            assert_eq!(row.index as usize, i);
        }
        let mut short = [0xAB;63];
        assert_eq!(parsed.write_probe(&mut short), 10);
        assert_eq!(short, [0xAB;63]);
    }
    let mixed = parse_contract(fixture_string(MIXED, "source").as_bytes(), sha256).unwrap();
    let direct = mixed.projection().operations.iter().find(|op| op.suffix == "direct_0").unwrap();
    assert_eq!(direct.c_prototype(), "uint32_t bffi_full1_direct_0(uint64_t, int32_t, int32_t, uint64_t *, uint64_t *);");
    assert_eq!(direct.rust_prototype(), "unsafe extern \"C\" fn(u64, i32, i32, *mut u64, *mut u64) -> u32");
    let Descriptor::Object(wide) = &mixed.projection().rows[6].row else { panic!("missing wide row") };
    let Descriptor::Array(params) = &wide["params"] else { panic!("missing params") };
    assert_eq!(params.len(),17);
    let objects = parse_contract(fixture_string(OBJECTS, "source").as_bytes(), sha256).unwrap();
    assert_eq!(objects.projection().rows[2].entry, Entry::Exclusive);
    assert_eq!(objects.projection().rows[3].entry, Entry::PoolAcquire);
    assert_eq!(objects.projection().rows[3].class_index, Some(1));
    assert_eq!(objects.projection().callbacks[1].trampoline.as_ref().unwrap().args[0].ty.bun(), "cstring");
}

#[test]
fn rejects_corruption_before_probe() {
    let empty = fixture_string(EMPTY, "source");
    let mixed = fixture_string(MIXED, "source");
    let objects = fixture_string(OBJECTS, "source");
    let cases = [
        (empty.replace("\"bffi\":3", "\"bffi\":3,\"bffi\":3"), "$.bffi", "DUPLICATE"),
        (empty.replace("\"buffer_copy_release\",\"buffer_free\"", "\"buffer_free\",\"buffer_copy_release\""),
            "$.controls[1]", "NONCANONICAL_ORDER"),
        (mixed.replace("{\"item\":{\"id\":\"Nested\",\"kind\":\"ref\"},\"kind\":\"seq\"}",
            "{\"id\":\"Nested\",\"kind\":\"ref\"}"), "$.types[1].fields[0].type.id", "INLINE_CYCLE"),
        ("[".repeat(65) + &"]".repeat(65), "$", "STRUCTURE_LIMIT"),
        (empty.replace("\"bounded\",", ""), "$.required[0]", "PROJECTION_MISMATCH"),
        (empty.replace("\"bffi\":3", "\"bffi\":4"), "$.bffi", "UNSUPPORTED_VERSION"),
        (empty.replace("\"buffer_free\",", ""), "$.controls[1]", "PROJECTION_MISMATCH"),
        (mixed.replacen("\"batch\":false,", "", 1), "$.functions[0].batch", "MISSING_FIELD"),
        (objects.replace("\"ownership\":\"local\",\"pool\":{", "\"ownership\":\"shared\",\"pool\":{"),
            "$.classes[1].pool", "POOL_CLASS_CONTEXT"),
        (objects.replace("\"resource\":\"buffer\",\"result\":{\"kind\":\"utf8\"},\"route\":\"frame\"",
            "\"resource\":\"buffer\",\"result\":{\"kind\":\"utf8\"},\"route\":\"direct\""), "$.functions[0].route", "ROUTE_CONTEXT"),
    ];
    for (source, path, reason) in cases {
        let err = parse_contract(source.as_bytes(), sha256).unwrap_err();
        assert_eq!((err.path.as_str(),err.reason),(path,reason));
    }
}

#[test]
fn scalar_profiles_match_shared_sources() {
    use bffi::full::contract::parse_fast_contract;
    assert_eq!(include_str!("../../../../src/codegen/fast-1-abi.json"),
        include_str!("../../../../../../crates/bffi/src/full/fast-1-abi.json"));
    for (source, mask) in [
        (include_bytes!("../../fast-1/add.json").as_slice(), 647|(1<<18)|(1<<25)|(1<<26)),
        (include_bytes!("../../fast-1/getter.json").as_slice(), 647|64|(1<<24)|(1<<25)),
        (include_bytes!("../../fast-1/mixed.json").as_slice(), 647|64|(1<<18)|(7<<24)),
    ] {
        assert!(parse_contract(source,sha256).is_err());
        let artifact=parse_fast_contract(source,sha256).unwrap();
        assert_eq!(artifact.projection().mask,mask);
        assert_eq!(artifact.probe()[20],3);
        for op in &artifact.projection().operations {
            if op.suffix.starts_with("fast1_"){
                assert!(op.c_prototype().ends_with("uint8_t *, uint32_t);"));
            }
        }
    }
    assert!(ModuleDescriptor{module:"empty".into(),module_id:"fixtures.empty".into(),..Default::default()}.profile_artifact(sha256,true).is_err());
}
