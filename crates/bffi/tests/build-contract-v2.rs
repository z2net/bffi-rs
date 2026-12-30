//! Cross-language golden body from actual macro expansions.
#![cfg(all(feature = "class", feature = "stream", feature = "async"))]
#![allow(clippy::unwrap_used, missing_docs)]

use bffi::{
    build::loader_json::v2::contract_body,
    dts::v2::{Contract, Declaration, Wire},
};

#[derive(bffi::BffiRecord)]
pub struct Sample {
    pub delta: i16,
    pub count: u16,
    pub weights: Option<Vec<f32>>,
    pub chunks: Vec<Vec<u8>>,
    pub children: Vec<Sample>,
}
#[derive(bffi::BffiEnum)]
pub enum Event {
    Start,
    Data { sample: Sample, timestamp: u64 },
}
#[derive(Debug, bffi::BffiError)]
pub enum LookupError {
    #[bffi(code = 0x1001)]
    Missing { id: u64 },
}
#[bffi::bffi]
pub fn lookup(id: u64) -> Result<u32, LookupError> {
    Err(LookupError::Missing { id })
}
#[bffi::bffi]
pub fn echo(data: Vec<i8>, scale: Option<u16>, event: Event) -> Event {
    let _ = (data, scale);
    event
}
#[bffi::bffi_async]
pub async fn answer(text: String) -> i32 {
    let _ = text;
    42
}
#[bffi::bffi_stream]
pub fn items() -> impl Iterator<Item = i16> + Send {
    1..=3
}
#[bffi::bffi_class(tag = 0x0160)]
pub struct Counter {
    pub value: u32,
}
#[bffi::bffi_impl]
impl Counter {
    #[bffi::bffi_constructor]
    pub fn new(start: u32) -> Self {
        Self { value: start }
    }
    pub fn doubled(&self) -> u32 {
        self.value * 2
    }
}

#[test]
fn body() {
    let mut module = Contract {
        module: "fixture",
        module_id: "test.fixture",
        types: &[Sample::BFFI_V2, Event::BFFI_V2, LookupError::BFFI_V2],
        functions: &[
            bffi_meta_lookup::V2,
            bffi_meta_echo::V2,
            bffi_meta_answer::V2,
            bffi_meta_items::V2,
        ],
        classes: &[bffi_meta_counter_impl::V2],
    };
    let actual = contract_body(&module).unwrap();
    assert_eq!(actual, include_str!("loader_json/v2-body.json"));
    let broken = [Declaration::Record(
        Sample::BFFI_RECORD_DEF,
        &[Wire::Unknown; 5],
    )];
    module.types = &broken;
    assert!(
        contract_body(&module)
            .unwrap_err()
            .contains("Sample.delta: UNKNOWN_EVIDENCE")
    );
}
