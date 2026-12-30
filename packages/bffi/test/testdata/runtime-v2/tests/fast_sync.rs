use bffi::{bffi_export, bffi_export_class, bffi_module};
use sha2::{Digest, Sha256};
fn sha(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}
#[bffi_export]
fn boolean(x: bool) -> bool {
    !x
}
#[bffi_export]
fn direct(x: i64, y: u64) -> i64 {
    x.wrapping_add(y as i64)
}
#[bffi_export]
fn nothing() {}
#[bffi_export]
fn unwind() -> u32 {
    panic!("fixture")
}
struct Values;
#[bffi_export_class]
impl Values {
    #[bffi_constructor]
    pub fn new() -> Self {
        Self
    }
    #[bffi_getter]
    pub fn a(&self) -> bool {
        true
    }
    #[bffi_getter]
    pub fn b(&self) -> i8 {
        i8::MIN
    }
    #[bffi_getter]
    pub fn c(&self) -> i16 {
        i16::MIN
    }
    #[bffi_getter]
    pub fn d(&self) -> i32 {
        i32::MIN
    }
    #[bffi_getter]
    pub fn e(&self) -> i64 {
        i64::MIN
    }
    #[bffi_getter]
    pub fn f(&self) -> u8 {
        u8::MAX
    }
    #[bffi_getter]
    pub fn g(&self) -> u16 {
        u16::MAX
    }
    #[bffi_getter]
    pub fn h(&self) -> u32 {
        u32::MAX
    }
    #[bffi_getter]
    pub fn i(&self) -> u64 {
        u64::MAX
    }
    #[bffi_getter]
    pub fn j(&self) -> f32 {
        -0.0
    }
    #[bffi_getter]
    pub fn k(&self) -> f64 {
        f64::from_bits(0xfff8000000000001)
    }
    pub fn plain(&self) -> u32 {
        7
    }
}
bffi_module!(
    profile = "fast-1",
    module = "testValues",
    id = "sample.values",
    sha256 = sha,
    functions = [unwind, nothing, boolean, direct],
    classes = [Values]
);
use module_def::*;
#[test]
fn checked_native_replies() {
    let mut bytes = [0u64; 517];
    let p = bytes.as_mut_ptr().cast::<u8>();
    let (mut owner, mut err, mut raw, mut out) = (0, 0, 0, 0);
    // SAFETY: disjoint initialized storage with a spare word for the shifted test.
    unsafe {
        for (cap, s) in [(0, 10), (4119, 10), (4121, 11)] {
            assert_eq!(bffi_fast1_get(0, 0, 0, p, cap), s);
        }
        assert_eq!(bffi_fast1_get(0, 0, 0, p.add(1), 4120), 11);
        assert_eq!(bffi_fast1_get(0, 0, 0, std::ptr::null_mut(), 4120), 9);
        assert_eq!(bytes, [0; 517]);
        bytes[2] = 11;
        assert_eq!(bffi_fast1_get(0, 0, 0, p, 4120), 11);
        assert_eq!(bytes[2], 11);
        bytes.fill(0);
        assert_eq!(bffi_fast1_get(0, 0, 0, p, 4120), 3);
        assert_eq!(bffi_full1_open(1, &mut owner, &mut err), 0);
        let empty = [7u8, 0, 0, 0, 0];
        assert_eq!(
            bffi_full1_call(owner, 4, 0, empty.as_ptr(), 5, &mut raw, &mut err),
            0
        );
        assert_ne!(raw, 0);
        for (i, b) in [
            1,
            i8::MIN as u64,
            i16::MIN as u64,
            i32::MIN as u64,
            i64::MIN as u64,
            255,
            65535,
            u32::MAX as u64,
            u64::MAX,
            (-0f64).to_bits(),
            0x7ff8000000000000,
        ]
        .into_iter()
        .enumerate()
        {
            bytes.fill(0);
            bytes[515] = 123;
            assert_eq!(bffi_fast1_get(owner, 5 + i as u32, raw, p, 4120), 0);
            assert_eq!(&bytes[..3], &[b, i as u64 + 17, 0]);
            assert_eq!(bytes[515], 123);
            assert_eq!(
                bffi_full1_call(
                    owner,
                    5 + i as u32,
                    raw,
                    empty.as_ptr(),
                    5,
                    &mut out,
                    &mut err
                ),
                0
            );
            assert_eq!(bffi_full1_buffer_free(owner, out), 0);
        }
        for (idx, this) in [(16, raw), (5, 0), (4, raw), (0, raw), (u32::MAX, raw)] {
            bytes.fill(0);
            assert_eq!(bffi_fast1_get(owner, idx, this, p, 4120), 11);
            assert_eq!(bytes[1] as u32, 1);
        }
        bytes.fill(0);
        assert_eq!(bffi_fast1_direct_0(owner, 2, p, 4120), 11);
        bytes.fill(0);
        assert_eq!(bffi_fast1_direct_1(owner, i64::MIN, u64::MAX, p, 4120), 0);
        assert_eq!(bytes[0], i64::MAX as u64);
        bytes.fill(0);
        assert_eq!(bffi_fast1_direct_2(owner, p, 4120), 0);
        assert_eq!(bytes[1], 16);
        bytes.fill(0);
        assert_eq!(bffi_fast1_direct_3(owner, p, 4120), 2);
        assert_eq!(bytes[1] as u32, 1);
        let wrong = std::thread::spawn(move || {
            let mut a = [0u64; 515];
            bffi_fast1_get(owner, 5, raw, a.as_mut_ptr().cast(), 4120)
        })
        .join()
        .unwrap();
        assert_eq!(wrong, 12);
        let mut other = 0;
        assert_eq!(bffi_full1_open(1, &mut other, &mut err), 0);
        bytes.fill(0);
        assert_eq!(bffi_fast1_get(other, 5, raw, p, 4120), 4);
        assert_eq!(bffi_full1_close(other, &mut out, &mut err), 0);
        assert_eq!(bffi_full1_release(owner, raw, &mut err), 0);
        bytes.fill(0);
        assert_eq!(bffi_fast1_get(owner, 5, raw, p, 4120), 4);
        bytes.fill(0);
        assert_eq!(
            module_def::runtime()
                .unwrap()
                .direct(owner, 2, &mut out, &mut err, || {
                    assert_eq!(bffi_fast1_get(owner, 5, raw, p, 4120), 5);
                    assert_eq!(bytes, [0; 517]);
                    Ok(0)
                }),
            0
        );
        assert_eq!(bffi_full1_close(owner, &mut out, &mut err), 0);
        assert_eq!(out, 1);
        assert_eq!(bffi_fast1_get(owner, 5, raw, p, 4120), 4);
    }
}
