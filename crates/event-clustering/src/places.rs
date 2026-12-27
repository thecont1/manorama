use crate::{
    gazetteer::{candidates, parse, Place},
    Calendar, EventCluster, EventClusterer, GeoCell, MediaMetadataItem,
};
use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};

static ROWS: OnceLock<Option<Vec<Place<'static>>>> = OnceLock::new();

#[cfg(test)]
#[test]
fn independent_moments_and_home_cell() {
    let mut items = vec![];
    for (id, time) in [("a", 0.), ("b", 1.), ("c", 121.)] {
        let mut item = MediaMetadataItem::new(id, time);
        item.latitude = Some(12.9763);
        item.longitude = Some(77.5929);
        items.push(item);
    }
    let names = |n: usize, source: &[MediaMetadataItem]| {
        let event = EventCluster {
            id: "e".into(),
            start_date: 0.,
            end_date: 121.,
            is_multi_day: false,
            cover_item_id: "a".into(),
            item_ids: source[..n].iter().map(|x| x.id.clone()).collect(),
            sub_days: None,
        };
        let mut wire = serde_json::json!([{"id":"e"}]);
        annotate(
            &mut wire,
            &[event],
            source,
            Calendar::fixed_offset(0).unwrap(),
        );
        wire[0]["placeNames"].clone()
    };
    assert_eq!(names(2, &items), serde_json::json!(["Bengaluru"]));
    assert_eq!(names(3, &items), serde_json::json!(["Cubbon Park"]));
    let mut home = items[0].clone();
    home.id = "another-day".into();
    home.timestamp = 86400.;
    items.push(home);
    assert!(names(2, &items).is_null());
    assert_eq!(names(3, &items), serde_json::json!(["Cubbon Park"]));
}

pub fn annotate(
    wire: &mut serde_json::Value,
    events: &[EventCluster],
    items: &[MediaMetadataItem],
    calendar: Calendar,
) {
    let Some(rows) = ROWS.get_or_init(|| parse(include_bytes!(env!("MANORAMA_PLACES_RAW")))) else {
        return;
    };
    let Some(array) = wire.as_array_mut() else {
        return;
    };
    let Ok(engine) = EventClusterer::new("display", Default::default(), calendar) else {
        return;
    };
    let real: Vec<_> = items.iter().filter(|x| !x.is_screenshot).cloned().collect();
    let Ok(home) = engine.inferred_home_base(&real) else {
        return;
    };
    let index: HashMap<_, _> = real.iter().map(|x| (&x.id, x)).collect();
    let mut cache = HashMap::new();
    let mut stop = |ids: &[String]| -> Option<String> {
        let mut minutes = HashSet::new();
        let mut votes = HashMap::new();
        for id in ids {
            let Some(item) = index.get(id) else { continue };
            let (Some(lat), Some(lon)) = (item.latitude, item.longitude) else {
                continue;
            };
            if !(lat.abs() <= 90. && lon.abs() <= 180.)
                || (lat == 0. && lon == 0.)
                || !minutes.insert((item.timestamp / 60.).floor() as i64)
            {
                continue;
            }
            let key = ((lat * 1e5).round() as i32, (lon * 1e5).round() as i32);
            let hits = cache
                .entry(key)
                .or_insert_with(|| candidates(rows, lat, lon));
            for &(p, d) in hits.iter() {
                if p.kind == 0 && Some(GeoCell::new(lat, lon)) == home {
                    continue;
                }
                let v = votes.entry(p.id).or_insert((p, 0usize, 0usize));
                v.1 += 1;
                if d > 10. {
                    v.2 += 1
                }
            }
        }
        let (p, count, far) = votes
            .into_values()
            .filter(|(p, n, _)| *n > minutes.len() / 2 && (p.kind == 0 || *n >= 2))
            .max_by_key(|v| v.0.kind)?;
        Some(format!(
            "{}{}",
            if far * 2 >= count { "near " } else { "" },
            p.name
        ))
    };
    for (event, value) in events.iter().zip(array) {
        let mut names = Vec::new();
        if let Some(days) = &event.sub_days {
            for day in days {
                if let Some(name) = stop(&day.item_ids) {
                    if !names.contains(&name) {
                        names.push(name)
                    }
                }
                if names.len() == 32 {
                    break;
                }
            }
        } else if let Some(name) = stop(&event.item_ids) {
            names.push(name)
        }
        if !names.is_empty() {
            value["placeNames"] = serde_json::json!(names);
        }
    }
}
