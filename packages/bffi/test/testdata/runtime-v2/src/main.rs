fn main() -> Result<(), &'static str> {
    if std::env::args().nth(1).as_deref() == Some("legacy") {
        print!("{}", runtime_v2::legacy())
    } else {
        #[cfg(feature = "typed")]
        print!("{}", runtime_v2::typed::BFFI_TYPED_V2.manifest()?);
        #[cfg(not(feature = "typed"))]
        print!("{}", bffi::v2::manifest(&runtime_v2::BFFI_RUNTIME_V2)?)
    }
    Ok(())
}
