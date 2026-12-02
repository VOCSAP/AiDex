fn main() {
    std::process::exit(aidex_relay::run(std::env::args().skip(1).collect()));
}
