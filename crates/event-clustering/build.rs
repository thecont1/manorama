fn main() {
    println!("cargo:rustc-check-cfg=cfg(manorama_places)");
    println!("cargo:rerun-if-env-changed=MANORAMA_PLACES_RAW");
    if let Some(path) = std::env::var_os("MANORAMA_PLACES_RAW") {
        println!("cargo:rerun-if-changed={}", std::path::Path::new(&path).display());
        println!("cargo:rustc-cfg=manorama_places");
    }
}
