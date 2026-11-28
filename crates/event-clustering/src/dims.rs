//! Intrinsic pixel dimensions from bounded header bytes. Header parsing lives
//! here instead of introducing a bitmap/image framework: containers supply the
//! honest extent and no compressed pixel is ever decoded. Used by scan
//! ingestion (width/height on `MediaMetadataItem`) and by shells serving
//! originals, so every platform agrees on what a frame measures.

fn be16(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u16::from_be_bytes(bytes.get(at..at.checked_add(2)?)?.try_into().ok()?) as u32)
}
fn be32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        bytes.get(at..at.checked_add(4)?)?.try_into().ok()?,
    ))
}
fn extent(width: u32, height: u32) -> Option<(u32, u32)> {
    (width > 0 && height > 0 && width <= 65535 && height <= 65535).then_some((width, height))
}

/// Container-native dimensions with no rotation applied: JPEG SOF, PNG IHDR,
/// WebP VP8/VP8L/VP8X, ISO-BMFF ispe. Rotation is the caller's concern —
/// EXIF orientation for JPEG/TIFF, irot for ISO containers (applied inside
/// `iso_dimensions` because the box association is container truth).
pub fn container_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.get(12..16) == Some(b"IHDR") {
        return extent(be32(bytes, 16)?, be32(bytes, 20)?);
    }
    if bytes.starts_with(b"\xff\xd8") {
        let mut offset = 2;
        while offset + 4 <= bytes.len() {
            if bytes[offset] != 0xff {
                offset += 1;
                continue;
            }
            let marker = bytes[offset + 1];
            if marker == 0xda || marker == 0xd9 {
                break;
            }
            if marker == 0xff || marker == 0x00 || marker == 0xd8 || (0xd0..=0xd7).contains(&marker)
            {
                offset += 2;
                continue;
            }
            let length = be16(bytes, offset + 2)? as usize;
            if length < 2 || offset.checked_add(length + 2)? > bytes.len() {
                return None;
            }
            if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
                return extent(be16(bytes, offset + 7)?, be16(bytes, offset + 5)?);
            }
            offset += length + 2;
        }
    }
    if bytes.get(..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        let mut offset = 12usize;
        while offset + 8 <= bytes.len() {
            let size =
                u32::from_le_bytes(bytes.get(offset + 4..offset + 8)?.try_into().ok()?) as usize;
            let end = offset.checked_add(8 + size)?;
            // A compressed VP8 payload may exceed the header window. Its first
            // ten bytes still contain the honest extent; never require pixels.
            let data = bytes.get(offset + 8..end.min(bytes.len()))?;
            match bytes.get(offset..offset + 4)? {
                b"VP8X" if data.len() >= 10 => {
                    let le24 = |i| {
                        u32::from(data[i])
                            | u32::from(data[i + 1]) << 8
                            | u32::from(data[i + 2]) << 16
                    };
                    return extent(1 + le24(4), 1 + le24(7));
                }
                b"VP8 " if data.len() >= 10 && data.get(3..6) == Some(b"\x9d\x01\x2a") => {
                    return extent(
                        u16::from_le_bytes(data[6..8].try_into().ok()?) as u32 & 0x3fff,
                        u16::from_le_bytes(data[8..10].try_into().ok()?) as u32 & 0x3fff,
                    )
                }
                b"VP8L" if data.len() >= 5 && data[0] == 0x2f => {
                    let bits = u32::from_le_bytes(data[1..5].try_into().ok()?);
                    return extent((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
                }
                _ => {}
            }
            offset = offset.checked_add(8 + size + size % 2)?;
        }
    }
    if bytes.get(4..8) == Some(b"ftyp") {
        return iso_dimensions(bytes);
    }
    None
}

// Walk actual box boundaries (not a byte-pattern search into compressed data).
// Primary-item property associations choose its ispe/irot rather than a preview.
fn iso_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    fn boxes(bytes: &[u8]) -> Vec<(&[u8], &[u8])> {
        let mut found = Vec::new();
        let mut at = 0usize;
        while at + 8 <= bytes.len() {
            let Some(size) = be32(bytes, at) else { break };
            let (size, head) = if size == 1 {
                let Some(data) = bytes.get(at + 8..at + 16) else {
                    break;
                };
                let Ok(size) = usize::try_from(u64::from_be_bytes(data.try_into().unwrap())) else {
                    break;
                };
                (size, 16)
            } else if size == 0 {
                (bytes.len() - at, 8)
            } else {
                (size as usize, 8)
            };
            if size < head {
                break;
            }
            let Some(end) = at.checked_add(size).filter(|end| *end <= bytes.len()) else {
                break;
            };
            found.push((&bytes[at + 4..at + 8], &bytes[at + head..end]));
            at = end;
        }
        found
    }
    let meta = boxes(bytes)
        .into_iter()
        .find(|(kind, _)| *kind == b"meta")?
        .1;
    let children = boxes(meta.get(4..)?);
    let primary = children
        .iter()
        .find(|(kind, _)| *kind == b"pitm")
        .and_then(|(_, data)| {
            if *data.first()? == 0 {
                be16(data, 4)
            } else {
                be32(data, 4)
            }
        });
    let iprp = children.iter().find(|(kind, _)| *kind == b"iprp")?.1;
    let properties = boxes(iprp);
    let ipco = properties.iter().find(|(kind, _)| *kind == b"ipco")?.1;
    let props = boxes(ipco);
    let associations = properties
        .iter()
        .find(|(kind, _)| *kind == b"ipma")
        .and_then(|(_, data)| {
            let primary = primary?;
            let version = *data.first()?;
            let large = *data.get(3)? & 1 != 0;
            let count = be32(data, 4)? as usize;
            if count > 100_000 {
                return None;
            }
            let mut at = 8;
            let mut selected = None;
            for _ in 0..count {
                let id = if version < 1 {
                    let id = be16(data, at)?;
                    at += 2;
                    id
                } else {
                    let id = be32(data, at)?;
                    at += 4;
                    id
                };
                let count = *data.get(at)?;
                at += 1;
                let mut ids = vec![];
                for _ in 0..count {
                    let index = if large {
                        let n = be16(data, at)? as usize & 0x7fff;
                        at += 2;
                        n
                    } else {
                        let n = *data.get(at)? as usize & 0x7f;
                        at += 1;
                        n
                    };
                    if index > 0 {
                        ids.push(index - 1)
                    }
                }
                if id == primary {
                    selected = Some(ids)
                }
            }
            selected
        });
    // Ambiguous secondary extents are not permission to reserve a larger box
    // than the primary photograph. A missing association fails closed unless
    // there is exactly one pixel extent in the container.
    if associations.is_none() && props.iter().filter(|(kind, _)| *kind == b"ispe").count() != 1 {
        return None;
    }
    let indices = associations.unwrap_or_else(|| (0..props.len()).collect());
    let mut best = None;
    let mut rotate = false;
    for index in indices {
        let (kind, data) = *props.get(index)?;
        if kind == b"ispe" {
            let dim = extent(be32(data, 4)?, be32(data, 8)?)?;
            if best.map_or(true, |(w, h)| {
                u64::from(dim.0) * u64::from(dim.1) > u64::from(w) * u64::from(h)
            }) {
                best = Some(dim)
            }
        } else if kind == b"irot" {
            rotate = *data.first()? & 1 != 0;
        }
    }
    let (w, h) = best?;
    Some(if rotate { (h, w) } else { (w, h) })
}

/// Combine container truth with EXIF orientation: camera JPEGs carry their
/// pixel extent in the SOF marker and their display rotation in EXIF. The
/// pair callers store is the displayed-pixel extent — what a viewer lays out.
pub fn displayed_dimensions(container: (u32, u32), exif_orientation: Option<u32>) -> (u32, u32) {
    let swap = exif_orientation.is_some_and(|o| (5..=8).contains(&o));
    if swap {
        (container.1, container.0)
    } else {
        container
    }
}
