fn main() {
    println!(
        "{}",
        bffi::build::loader_json::to_json(&profile_fixture::MODULE)
    );
}
