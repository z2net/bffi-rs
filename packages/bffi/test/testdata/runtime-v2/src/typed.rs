use bffi::bffi_sync_v2;
#[derive(bffi::BffiRecord, bffi::BffiTyped)]
pub struct Sample {
    pub delta: i16,
    pub count: u16,
    pub weights: Option<Vec<f32>>,
    pub chunks: Vec<Vec<u8>>,
    pub children: Vec<Sample>,
}
#[derive(bffi::BffiEnum, bffi::BffiTyped)]
pub enum Event {
    Start,
    Data { sample: Sample, timestamp: u64 },
}

#[bffi_sync_v2("sum.v1")]
fn add(a: u32, b: u32) -> u32 {
    a.wrapping_add(b)
}
#[bffi_sync_v2]
fn signed(v: Option<i64>) -> i64 {
    v.unwrap_or(7)
}
#[bffi_sync_v2]
fn unsigned(v: Option<u64>) -> u64 {
    v.unwrap_or(8)
}
#[bffi_sync_v2]
fn size(data: Option<&[u8]>) -> i32 {
    data.map_or(-1, |x| x.len() as i32)
}
#[bffi_sync_v2]
fn maybe_text(present: bool) -> Option<String> {
    present.then(String::new)
}
#[bffi_sync_v2]
fn maybe_bytes(present: bool) -> Option<Vec<u8>> {
    present.then(Vec::new)
}
#[bffi_sync_v2]
fn text(v: Option<&str>) -> Option<String> {
    v.map(str::to_owned)
}
#[bffi_sync_v2]
fn bytes(v: &[u8]) -> Vec<u8> {
    v.to_vec()
}
#[bffi_sync_v2]
fn widths(a: i8, b: u8, c: i16, d: u16, e: i32, f: u32) -> bool {
    a < 0 && b > 0 && c < 0 && d > 0 && e < 0 && f > 0
}
#[bffi_sync_v2]
fn single(v: f32) -> f32 {
    v
}
#[bffi_sync_v2]
fn double(v: f64) -> f64 {
    v
}
#[bffi_sync_v2]
fn noop() {}
#[bffi_sync_v2]
fn echo(data: Vec<i8>, scale: Option<u16>, event: Event) -> Event {
    if data == [-128, 127] && scale == Some(65535) {
        event
    } else {
        Event::Start
    }
}
// Each level contributes one record and its children sequence.
#[bffi_sync_v2]
fn tree(levels: u8) -> Sample {
    Sample {
        delta: 0,
        count: 1,
        weights: None,
        chunks: vec![],
        children: if levels > 1 {
            vec![tree(levels - 1)]
        } else {
            vec![]
        },
    }
}
#[bffi_sync_v2]
fn mirror(node: Sample) -> Sample {
    node
}
#[cfg(not(feature = "mixed"))]
bffi::bffi_typed_v2!(
    module = "lookup",
    family = "fixture.lookup",
    sha256 = super::digest,
    functions = [
        bffi_typed_add::BINDING,
        bffi_typed_signed::BINDING,
        bffi_typed_unsigned::BINDING,
        bffi_typed_size::BINDING,
        bffi_typed_maybe_text::BINDING,
        bffi_typed_maybe_bytes::BINDING,
        bffi_typed_text::BINDING,
        bffi_typed_bytes::BINDING,
        bffi_typed_widths::BINDING,
        bffi_typed_single::BINDING,
        bffi_typed_double::BINDING,
        bffi_typed_noop::BINDING,
        bffi_typed_tree::BINDING,
        bffi_typed_mirror::BINDING,
        bffi_typed_echo::BINDING
    ],
    types = [Sample => "sample.v1", Event => "event.v1"]
);

#[cfg(feature = "mixed")]
use bffi::v2::{ImmediateCause, WithContext};
#[cfg(feature = "mixed")]
#[derive(Debug, bffi::BffiRecord, bffi::BffiTyped)]
pub struct Detail {
    pub absent: Option<String>,
    pub present: Option<Vec<u8>>,
}
#[cfg(feature = "mixed")]
#[derive(Debug, bffi::BffiErrorV2)]
#[bffi_family("read.v1")]
pub enum ReadError {
    #[bffi(code = 4097)]
    Missing {
        key: u64,
        delta: i16,
        label: String,
        raw: Vec<u8>,
        retry: bool,
        detail: Detail,
    },
    #[bffi(code = 4098)]
    Empty,
}
#[cfg(feature = "mixed")]
#[derive(Debug, bffi::BffiError)]
#[bffi_family("source.v1")]
pub enum SourceError {
    #[bffi(code = 4097)]
    Missing { offset: i64 },
}
#[cfg(feature = "mixed")]
#[bffi_sync_v2]
fn read(key: u64) -> Result<String, WithContext<ReadError>> {
    if key == 0 {
        return Ok("ok".into());
    }
    Err(WithContext {
        error: Box::new(if key == 1 {
            ReadError::Empty
        } else {
            ReadError::Missing {
                key,
                delta: -8,
                label: "é\0".into(),
                raw: vec![0, 255],
                retry: true,
                detail: Detail {
                    absent: None,
                    present: Some(vec![]),
                },
            }
        }),
        message: if key == 2 {
            "x".repeat(1 << 20)
        } else {
            "read\0failed".into()
        },
        cause: Some(ImmediateCause {
            name: Some("Store".into()),
            message: "cause\0é".into(),
        }),
    })
}
#[cfg(feature = "mixed")]
#[bffi::bffi_task_v2]
async fn fetch(key: u64, suffix: String) -> Result<String, WithContext<ReadError>> {
    if key == 3 {
        std::future::pending::<()>().await
    }
    read(key).map(|s| s + &suffix)
}
#[cfg(feature = "mixed")]
#[bffi::bffi_task_v2]
async fn echo_bytes(present: bool, input: Vec<u8>) -> Result<Option<Vec<u8>>, SourceError> {
    Ok(present.then_some(input))
}
#[cfg(feature = "mixed")]
#[bffi::bffi_pull_v2]
fn rows(
    key: u64,
) -> impl Iterator<Item = Result<Result<String, WithContext<ReadError>>, SourceError>> + Send {
    [
        Ok(read(key)),
        Ok(read(0)),
        Err(SourceError::Missing { offset: i64::MIN }),
        Ok(read(0)),
    ]
    .into_iter()
}
#[cfg(feature = "push")]
#[bffi::bffi_push_v2]
fn events(
    count: u32,
) -> impl Iterator<Item = Result<Result<String, WithContext<ReadError>>, SourceError>> + Send {
    (0..count)
        .map(|i| Ok(Ok(i.to_string())))
        .chain(rows(if count == 0 { 1 } else { 99 }))
}
#[cfg(feature = "push")]
#[bffi::bffi_pull_v2]
fn many(
    count: u32,
) -> impl Iterator<Item = Result<Result<String, WithContext<ReadError>>, SourceError>> + Send {
    (0..count).map(|i| Ok(Ok(i.to_string()))).chain(rows(99))
}
#[cfg(feature = "push")]
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

#[cfg(feature = "push")]
static OPEN: AtomicBool = AtomicBool::new(false);
#[cfg(feature = "push")]
static COUNT: AtomicU32 = AtomicU32::new(0);

#[cfg(feature = "push")]
#[bffi_sync_v2]
fn gate(open: bool) {
    OPEN.store(open, Ordering::Release)
}

#[cfg(feature = "push")]
#[bffi_sync_v2]
fn produced() -> u32 {
    COUNT.load(Ordering::Acquire)
}

// Fixture only. Hold a worker poll across owner close, with a fail-safe deadline.
#[cfg(feature = "push")]
#[bffi::bffi_push_v2]
fn paused() -> impl Iterator<Item = Result<Result<u32, ReadError>, SourceError>> + Send {
    std::iter::once_with(|| {
        let start = std::time::Instant::now();
        COUNT.store(1, Ordering::Release);
        while !OPEN.load(Ordering::Acquire) && start.elapsed().as_secs() < 5 {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        COUNT.store(2, Ordering::Release);
        Ok(Ok(42))
    })
}
#[cfg(feature = "push")]
#[bffi::bffi_push_v2]
fn slow() -> impl Iterator<Item = Result<Result<u32, ReadError>, SourceError>> + Send {
    (0..512).map(|i| {
        COUNT.store(i + 1, Ordering::Release);
        Ok(Ok(i))
    })
}
#[cfg(feature = "push")]
bffi::bffi_typed_v2!(
    delivery = true,
    module = "lookup",
    family = "fixture.lookup",
    sha256 = super::digest,
    functions = [
        bffi_typed_events::BINDING,
        bffi_typed_many::BINDING,
        bffi_typed_fetch::BINDING,
        bffi_typed_read::BINDING,
        bffi_typed_paused::BINDING,
        bffi_typed_slow::BINDING,
        bffi_typed_produced::BINDING,
        bffi_typed_gate::BINDING
    ],
    types = [Detail => "detail.v1"]
);
#[cfg(all(feature = "mixed", not(any(feature = "push", feature = "classes"))))]
bffi::bffi_typed_v2!(
    delivery = true,
    module = "lookup",
    family = "fixture.lookup",
    sha256 = super::digest,
    functions = [
        bffi_typed_read::BINDING,
        bffi_typed_fetch::BINDING,
        bffi_typed_echo_bytes::BINDING,
        bffi_typed_rows::BINDING,
        bffi_typed_add::BINDING,
        bffi_typed_signed::BINDING,
        bffi_typed_unsigned::BINDING,
        bffi_typed_size::BINDING,
        bffi_typed_maybe_text::BINDING,
        bffi_typed_maybe_bytes::BINDING,
        bffi_typed_text::BINDING,
        bffi_typed_bytes::BINDING,
        bffi_typed_widths::BINDING,
        bffi_typed_single::BINDING,
        bffi_typed_double::BINDING,
        bffi_typed_noop::BINDING,
        bffi_typed_tree::BINDING,
        bffi_typed_mirror::BINDING,
        bffi_typed_echo::BINDING
    ],
    types = [Detail => "detail.v1", Sample => "sample.v1", Event => "event.v1"]
);

#[cfg(feature = "classes")]
#[bffi::bffi_class_v2(tag = 0x0142)]
pub struct Counter {
    pub value: u32,
    // Ensure the class transport never requires Send or Sync.
    marker: std::rc::Rc<u32>,
}
#[cfg(feature = "classes")]
#[bffi::bffi_impl_v2]
impl Counter {
    #[bffi::bffi_constructor]
    pub fn new(start: u32) -> Self {
        Self {
            value: start,
            marker: std::rc::Rc::new(2),
        }
    }
    pub fn doubled(&self) -> u32 {
        self.value.saturating_mul(*self.marker)
    }
    pub fn checked(&self, n: i64) -> Result<i64, SourceError> {
        if n < 0 {
            Err(SourceError::Missing { offset: n })
        } else {
            Ok(i64::from(self.value).saturating_add(n))
        }
    }
}
#[cfg(all(feature = "classes", not(any(feature = "push", feature = "extended"))))]
bffi::bffi_typed_v2!(
    delivery = true,
    module = "lookup",
    family = "fixture.lookup",
    sha256 = super::digest,
    functions = [bffi_typed_add::BINDING],
    types = [],
    classes = [Counter]
);

#[cfg(feature = "extended")]
#[bffi::bffi_class_v2(tag = 0x0143)]
pub struct Reader {
    pub base: u32,
}
#[cfg(feature = "extended")]
#[bffi::bffi_impl_v2(async_owned)]
impl Reader {
    #[bffi::bffi_constructor]
    pub fn new(base: u32) -> Self {
        Self { base }
    }
    pub async fn fetch(&self, key: u64) -> Result<u32, WithContext<ReadError>> {
        if key == 3 {
            return std::future::pending().await;
        }
        bffi::sleep(std::time::Duration::from_millis(2)).await;
        read(key)?;
        Ok(self.base)
    }
}

#[cfg(feature = "extended")]
#[bffi::bffi_class_v2(tag = 0x0144)]
pub struct Filter {
    threshold: i32,
}
#[cfg(feature = "extended")]
#[bffi::bffi_impl_v2(callback)]
impl Filter {
    #[bffi::bffi_constructor]
    pub fn new(threshold: i32) -> Self {
        Self { threshold }
    }
    pub fn invoke(&self, key: u64, value: i32) -> Result<bool, WithContext<ReadError>> {
        read(key)?;
        Ok(value >= self.threshold)
    }
}

#[cfg(all(feature = "extended", not(feature = "push")))]
bffi::bffi_typed_v2!(
 delivery=true,module="lookup",family="fixture.lookup",sha256=super::digest,
 functions=[bffi_typed_read::BINDING,bffi_typed_fetch::BINDING,bffi_typed_rows::BINDING],
 types=[Detail=>"detail.v1"],classes=[Reader,Filter,Counter]
);
