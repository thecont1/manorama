use std::{
    fs,
    io::{self, BufRead},
};

struct Place<'a> {
    lat: f64,
    lon: f64,
    id: u32,
    kind: usize,
    name: &'a str,
}

fn parse(mut data: &[u8]) -> Option<Vec<Place<'_>>> {
    fn take<'a>(d: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
        let (a, b) = d.split_at_checked(n)?;
        *d = b;
        Some(a)
    }
    macro_rules! read {
        ($t:ty) => {
            <$t>::from_le_bytes(
                take(&mut data, std::mem::size_of::<$t>())?
                    .try_into()
                    .ok()?,
            )
        };
    }
    if take(&mut data, 4)? != b"MP01" {
        return None;
    }
    take(&mut data, 64)?;
    let zones = read!(u16);
    for _ in 0..zones {
        let n = read!(u8);
        take(&mut data, n as usize)?;
    }
    let mut rows = Vec::new();
    let mut prev = -90.0;
    for _ in 0..read!(u32) {
        let lat = read!(i32) as f64 / 1e5;
        let lon = read!(i32) as f64 / 1e5;
        let id = read!(u32);
        let kind = read!(u8) as usize;
        take(&mut data, 2)?;
        if read!(u16) >= zones || kind > 2 || lat.abs() > 90. || lon.abs() > 180. || lat < prev {
            return None;
        }
        let len = read!(u8);
        let name = std::str::from_utf8(take(&mut data, len as usize)?).ok()?;
        rows.push(Place {
            lat,
            lon,
            id,
            kind,
            name,
        });
        prev = lat;
    }
    data.is_empty().then_some(rows)
}

fn lookup(rows: &[Place], lat: f64, lon: f64) -> String {
    if !(lat.abs() <= 90. && lon.abs() <= 180.) {
        return "-".into();
    }
    let lo = rows.partition_point(|p| p.lat < lat - 0.37);
    let mut best = [40., 1., 0.4];
    let mut hits: [Option<&Place>; 3] = [None; 3];
    for p in &rows[lo..] {
        if p.lat > lat + 0.37 {
            break;
        }
        let a = ((p.lat - lat).to_radians() / 2.).sin();
        let b = ((p.lon - lon).to_radians() / 2.).sin();
        let h = a * a + lat.to_radians().cos() * p.lat.to_radians().cos() * b * b;
        let d = 12742. * h.min(1.).sqrt().asin();
        let i = p.kind;
        if d < best[i] || (d == best[i] && p.id < hits[i].map_or(u32::MAX, |q| q.id)) {
            best[i] = d;
            hits[i] = Some(p);
        }
    }
    let mut candidates = Vec::new();
    for i in 0..3 {
        if let Some(p) = hits[i] {
            candidates.push(format!(
                "{}{}:{}:{}",
                if best[i] > 10. { "near " } else { "" },
                p.name,
                p.id,
                i
            ));
        }
    }
    if candidates.is_empty() {
        "-".into()
    } else {
        candidates.join(" | ")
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
