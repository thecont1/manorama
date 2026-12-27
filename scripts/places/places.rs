use std::{
    fs,
    io::{self, BufRead},
};

#[path = "../../crates/event-clustering/src/gazetteer.rs"]
mod gazetteer;
use gazetteer::parse;

fn lookup(rows: &[gazetteer::Place], lat: f64, lon: f64) -> String {
    let names: Vec<_> = gazetteer::candidates(rows, lat, lon)
        .iter()
        .map(|(p, d)| {
            format!(
                "{}{}:{}:{}",
                if *d > 10. { "near " } else { "" },
                p.name,
                p.id,
                p.kind
            )
        })
        .collect();
    if names.is_empty() {
        "-".into()
    } else {
        names.join(" | ")
    }
}

fn main() -> io::Result<()> {
    let data = fs::read(std::env::args().nth(1).unwrap())?;
    let rows = parse(&data).ok_or(io::ErrorKind::InvalidData)?;
    for line in io::stdin().lock().lines() {
        let xy: Vec<f64> = line?
            .split_whitespace()
            .filter_map(|s| s.parse().ok())
            .collect();
        println!(
            "{}",
            if xy.len() == 2 {
                lookup(&rows, xy[0], xy[1])
            } else {
                "-".into()
            }
        );
    }
    Ok(())
}
