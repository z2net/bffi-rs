#![allow(unused)]
use bffi_macros::bffi_impl_v2;

struct Example;
#[bffi_impl_v2(async_owned)]
impl Example {
    #[bffi_macros::bffi_constructor]
    fn new() -> Self { Self }
    async fn read(&self) -> u32 { 1 }
}

#[bffi_impl_v2(callback)]
impl Example {
    #[bffi_macros::bffi_constructor]
    fn new() -> Self { Self }
    fn invoke(&self) -> bool { true }
}

#[bffi_impl_v2(async_owned)]
impl Example {
    #[bffi_macros::bffi_constructor]
    fn new() -> Self { Self }
    async fn change(&mut self) {}
}
fn main() {}
