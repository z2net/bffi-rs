fn main() {
    println!(
        "{}",
        bffi::build::loader_json::to_json(&async_fixture::MODULE)
    );
}
