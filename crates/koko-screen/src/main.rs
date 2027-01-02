//! The helper on its own, for the live tests. `kokod screen-host` is what ships.

fn main() {
    std::process::exit(koko_screen::run_helper(std::env::args().nth(1).as_deref()));
}
