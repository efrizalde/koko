// Windows: give kokod's and koko's main thread the 8 MB stack that
// .cargo/config.toml asks for. The release cannot rely on that file: dist sets
// RUSTFLAGS (`-Ctarget-feature=+crt-static`) for the MSVC build, and cargo then
// ignores `target.<triple>.rustflags`, so shipped binaries would otherwise get
// the 1 MiB default. Both poll their root future on the main thread
// (`block_on(serve())`, `#[tokio::main]`).
fn main() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-bins=/STACK:8000000");
    }
}
