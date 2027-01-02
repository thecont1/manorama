// Benchmark only. A persistent process keeps model loading out of each probe.
// Read a length-prefixed PNG or JPEG; return a PNG for encode or bits for decode.
use image::ImageFormat;
use std::io::{self, Cursor, Read, Write};
use trustmark::{Error, Trustmark, Variant, Version};

fn main() -> io::Result<()> {
    let model = Trustmark::new(
        std::env::args_os().nth(1).expect("model directory"),
        Variant::P,
        Version::Bch5,
    )
    .expect("load P");
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut op = [0];
    while input.read(&mut op)? == 1 {
        let mut len = [0; 4];
        input.read_exact(&mut len)?;
        let mut data = vec![0; u32::from_be_bytes(len) as usize];
        input.read_exact(&mut data)?;
        let img = image::load_from_memory(&data).expect("decode fixture");
        let result = match op[0] {
            b'E' => {
                let mut bits = [0; 61];
                input.read_exact(&mut bits)?;
                let marked = model
                    .encode(String::from_utf8(bits.to_vec()).unwrap(), img, 0.95)
                    .expect("encode P");
                let mut png = Cursor::new(Vec::new());
                marked
                    .into_rgb8()
                    .write_to(&mut png, ImageFormat::Png)
                    .unwrap();
                png.into_inner()
            }
            b'D' => match model.decode(img) {
                Ok(bits) => bits.into_bytes(),
                Err(Error::CorruptWatermark) => Vec::new(),
                Err(error) => panic!("operational error: {error}"),
            },
            _ => panic!("unknown operation"),
        };
        output.write_all(&(result.len() as u32).to_be_bytes())?;
        output.write_all(&result)?;
        output.flush()?;
    }
    Ok(())
}
