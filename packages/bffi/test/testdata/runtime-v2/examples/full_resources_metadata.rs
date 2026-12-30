#[path = "../tests/support/full_resources.rs"]
mod fixture;

fn main() -> std::io::Result<()> {
    let path = std::env::args_os().nth(1).ok_or_else(|| std::io::Error::other("provide descriptor path"))?;
    fixture::module_def::emit(path)
}
