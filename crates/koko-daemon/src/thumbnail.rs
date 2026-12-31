//! Bounded, static previews. Originals retain their format and animation.
use anyhow::{Context, Result, ensure};
use image::AnimationDecoder as _;
use image::codecs::gif::GifDecoder;
use image::codecs::webp::WebPDecoder;
use image::{DynamicImage, ImageDecoder, ImageEncoder as _, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

/// Maximum animated image size returned inline without static flattening.
pub const MAX_ANIMATED_PREVIEW_BYTES: usize = 25 * 1024 * 1024;

/// Returns `true` when `bytes` is a multi-frame GIF or animated WebP container.
pub fn is_animated_image(bytes: &[u8]) -> bool {
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return GifDecoder::new(Cursor::new(bytes)).ok().is_some_and(|decoder| decoder.into_frames().take(2).count() > 1);
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return WebPDecoder::new(Cursor::new(bytes)).ok().is_some_and(|decoder| decoder.has_animation());
    }
    false
}

/// Canonical MIME type for animated GIF/WebP payloads.
pub fn animated_mime(bytes: &[u8]) -> Option<&'static str> {
    if !is_animated_image(bytes) {
        return None;
    }
    if bytes.starts_with(b"GIF8") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

pub const WIDTH: u32 = 560;
pub const HEIGHT: u32 = 352;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;
const MAX_DECODE_BYTES: u64 = 96 * 1024 * 1024;

pub fn make(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().context("This format has no static preview; open the original image")?;
    let (width, height) = decoder.dimensions();
    ensure!(
        u64::from(width) * u64::from(height) <= MAX_PIXELS && decoder.total_bytes() <= MAX_DECODE_BYTES,
        "This image is too large for a preview; open the original image"
    );
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    let preview = image.thumbnail(WIDTH.min(image.width()), HEIGHT.min(image.height()));
    let mut output = Cursor::new(Vec::new());
    preview.write_to(&mut output, ImageFormat::Png)?;
    Ok(output.into_inner())
}

/// A PNG copy of a TIFF or BMP upload, or `None` for any other format. macOS
/// often puts only TIFF on the clipboard when an image is copied from an app,
/// and neither clients nor most providers can show TIFF or BMP.
pub fn portable_png(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    if !matches!(reader.format(), Some(ImageFormat::Tiff | ImageFormat::Bmp)) {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(MAX_DECODE_BYTES * 4);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    let mut output = Cursor::new(Vec::new());
    image.write_to(&mut output, ImageFormat::Png).ok()?;
    Some(output.into_inner())
}

/// The most bytes one still image may carry to a provider. Several providers
/// reject a single image past about 5 MB, long after the 50 MB upload cap let
/// it in, so an oversized still is shrunk at attach time instead of failing
/// at send time (#257). The trigger is bytes, not dimensions: a tall
/// screenshot that is already small passes through at full height, where a
/// longest-edge cap would make it illegible.
pub const MAX_PROVIDER_IMAGE_BYTES: usize = 5 * 1024 * 1024;

/// Longest edge a resize will not shrink past. Below this the copy stops
/// being readable, so an image still over budget there is sent as the
/// smallest copy made rather than shrunk further.
const MIN_RESIZED_EDGE: u32 = 1024;

/// A provider-sized copy of an oversized still image, with its media type,
/// or `None` when the original should travel as it is: already inside the
/// budget, animated (never flattened), or a format with no decoder here
/// (HEIC and AVIF keep travelling as they are until a decoder route is
/// chosen). Orientation is applied and metadata is dropped, as thumbnails
/// already do. An opaque image becomes JPEG, which keeps its dimensions
/// where a re-encode alone fits; an image with real transparency stays PNG
/// and shrinks until it fits. The copy is returned only when it is smaller
/// than the original.
pub fn resize_oversized(bytes: &[u8]) -> Option<(Vec<u8>, &'static str)> {
    if bytes.len() <= MAX_PROVIDER_IMAGE_BYTES {
        return None;
    }
    let format = image::guess_format(bytes).ok()?;
    if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP) {
        return None;
    }
    if format == ImageFormat::Png && is_animated_png(bytes) {
        return None;
    }
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(32_768);
    limits.max_image_height = Some(32_768);
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    // An animated WebP decodes to its first frame through this path, which
    // would flatten it; leave animated images whole.
    if format == ImageFormat::WebP {
        let probe = WebPDecoder::new(Cursor::new(bytes)).ok()?;
        if probe.has_animation() {
            return None;
        }
    }
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    let transparent = has_transparency(&image);
    let (width, height) = (image.width(), image.height());
    let mut scale = 1.0f64;
    for _ in 0..6 {
        let resized;
        let candidate = if scale >= 1.0 {
            &image
        } else {
            let target_w = ((f64::from(width) * scale) as u32).max(1);
            let target_h = ((f64::from(height) * scale) as u32).max(1);
            resized = image.resize(target_w, target_h, image::imageops::FilterType::Lanczos3);
            &resized
        };
        let (encoded, mime) = encode_still(candidate, transparent)?;
        let longest = candidate.width().max(candidate.height());
        if encoded.len() <= MAX_PROVIDER_IMAGE_BYTES || longest <= MIN_RESIZED_EDGE {
            return (encoded.len() < bytes.len()).then_some((encoded, mime));
        }
        // Encoded size tracks pixel count, so the next try scales by the
        // square root of the overshoot, with a little headroom.
        scale *= ((MAX_PROVIDER_IMAGE_BYTES as f64 / encoded.len() as f64).sqrt() * 0.92).min(0.85);
    }
    None
}

/// Whether any pixel is not fully opaque. An alpha channel nobody uses does
/// not force the PNG path, so opaque screenshots can become JPEG.
fn has_transparency(image: &DynamicImage) -> bool {
    if !image.color().has_alpha() {
        return false;
    }
    if let Some(buffer) = image.as_rgba8() {
        return buffer.pixels().any(|pixel| pixel.0[3] < 255);
    }
    if let Some(buffer) = image.as_luma_alpha8() {
        return buffer.pixels().any(|pixel| pixel.0[1] < 255);
    }
    if let Some(buffer) = image.as_rgba16() {
        return buffer.pixels().any(|pixel| pixel.0[3] < u16::MAX);
    }
    if let Some(buffer) = image.as_luma_alpha16() {
        return buffer.pixels().any(|pixel| pixel.0[1] < u16::MAX);
    }
    if let Some(buffer) = image.as_rgba32f() {
        return buffer.pixels().any(|pixel| pixel.0[3] < 1.0);
    }
    true
}

fn encode_still(image: &DynamicImage, transparent: bool) -> Option<(Vec<u8>, &'static str)> {
    let mut output = Cursor::new(Vec::new());
    if transparent {
        image.write_to(&mut output, ImageFormat::Png).ok()?;
        Some((output.into_inner(), "image/png"))
    } else {
        let rgb = image.to_rgb8();
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 88);
        encoder.write_image(rgb.as_raw(), rgb.width(), rgb.height(), image::ExtendedColorType::Rgb8).ok()?;
        Some((output.into_inner(), "image/jpeg"))
    }
}

/// Whether a PNG carries an `acTL` chunk before its first `IDAT`, the mark
/// of an animated PNG. Resizing one would flatten it to a still.
fn is_animated_png(bytes: &[u8]) -> bool {
    let mut offset = 8usize;
    while let Some(header) = bytes.get(offset..offset + 8) {
        let Ok(length_bytes) = header[..4].try_into() else { return false };
        let length = u32::from_be_bytes(length_bytes) as usize;
        match &header[4..8] {
            b"acTL" => return true,
            b"IDAT" | b"IEND" => return false,
            _ => {}
        }
        offset += 8 + length + 4;
    }
    false
}

/// Edge of the square logo derived for a space.
pub const LOGO_EDGE: u32 = 128;

/// A 128×128 PNG of the centre square of a PNG, JPEG or WebP upload, with its
/// EXIF orientation applied. Every other format (GIF, SVG, AVIF…) is refused.
pub fn square_logo(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    ensure!(matches!(reader.format(), Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP)), "unsupported logo format");
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder()?;
    let (width, height) = decoder.dimensions();
    ensure!(u64::from(width) * u64::from(height) <= MAX_PIXELS && decoder.total_bytes() <= MAX_DECODE_BYTES, "logo image is too large");
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    let edge = image.width().min(image.height());
    ensure!(edge > 0, "logo image is empty");
    let square = image.crop_imm((image.width() - edge) / 2, (image.height() - edge) / 2, edge, edge);
    let logo = square.resize_exact(LOGO_EDGE, LOGO_EDGE, image::imageops::FilterType::Lanczos3);
    let mut output = Cursor::new(Vec::new());
    logo.write_to(&mut output, ImageFormat::Png)?;
    Ok(output.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tiff_and_bmp_uploads_become_pngs_and_others_are_left_alone() {
        let source = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(30, 20, image::Rgba([200, 10, 10, 255])));
        for format in [ImageFormat::Tiff, ImageFormat::Bmp] {
            let mut original = Cursor::new(Vec::new());
            source.write_to(&mut original, format).unwrap();
            let png = portable_png(original.get_ref()).unwrap();
            assert_eq!(image::guess_format(&png).unwrap(), ImageFormat::Png, "{format:?}");
            let decoded = image::load_from_memory(&png).unwrap().to_rgba8();
            assert_eq!((decoded.width(), decoded.height()), (30, 20));
            assert_eq!(decoded.get_pixel(5, 5), &image::Rgba([200, 10, 10, 255]));
        }
        let mut png = Cursor::new(Vec::new());
        source.write_to(&mut png, ImageFormat::Png).unwrap();
        assert!(portable_png(png.get_ref()).is_none());
        assert!(portable_png(b"II*\0 not really a tiff").is_none());
        assert!(portable_png(b"plain text").is_none());
    }
    #[test]
    fn previews_fit_bounds_preserve_alpha_and_aspect_ratio() {
        for (width, height) in [(1800, 600), (600, 1800), (80, 40)] {
            let source = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(width, height, image::Rgba([32, 64, 128, 128])));
            let mut original = Cursor::new(Vec::new());
            source.write_to(&mut original, ImageFormat::Png).unwrap();
            let bytes = make(original.get_ref()).unwrap();
            let preview = image::load_from_memory(&bytes).unwrap();
            assert!(preview.width() <= WIDTH && preview.height() <= HEIGHT);
            assert!(preview.width() <= width && preview.height() <= height);
            assert!((f64::from(preview.width()) / f64::from(preview.height()) - f64::from(width) / f64::from(height)).abs() < 0.02);
            assert_eq!(preview.to_rgba8().get_pixel(0, 0).0, [32, 64, 128, 128]);
        }
    }
    #[test]
    fn thumbnails_strip_location_metadata() {
        // A JPEG carrying an EXIF segment with a GPS-flavoured payload: the re-encoded thumbnail keeps none of it.
        let source = image::RgbImage::from_pixel(120, 80, image::Rgb([90, 120, 160]));
        let mut jpeg = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(source).write_to(&mut jpeg, ImageFormat::Jpeg).unwrap();
        let mut bytes = jpeg.into_inner();
        let exif: &[u8] = &[
            0xFF, 0xE1, 0x00, 0x22, b'E', b'x', b'i', b'f', 0, 0, b'M', b'M', 0, 0x2A, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0,
            6, 0, 0, 0, 0, 0, 0,
        ];
        bytes.splice(2..2, exif.iter().copied());
        assert!(bytes.windows(4).any(|w| w == b"Exif"));
        let thumb = make(&bytes).unwrap();
        assert!(!thumb.windows(4).any(|w| w == b"Exif"), "thumbnail kept EXIF metadata");
        // Orientation was applied before stripping: 120×80 tagged rotate-90 reads as 80×120.
        let decoded = image::load_from_memory(&thumb).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (80, 120));
    }

    #[test]
    fn thumbnail_transfer_benchmark() {
        // A photo-like 2400×1600 frame (smooth gradient plus per-pixel noise, which PNG stores poorly): the bytes a
        // transcript tile transfers for the thumbnail against the original it replaces.
        let source = image::RgbImage::from_fn(2400, 1600, |x, y| {
            let noise = ((x * 31 + y * 17) % 23) as u8;
            image::Rgb([((x / 10) % 256) as u8, ((y / 8) % 256) as u8, 128u8.wrapping_add(noise)])
        });
        let mut original = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(source).write_to(&mut original, ImageFormat::Png).unwrap();
        let original = original.into_inner();
        let thumb = make(&original).unwrap();
        eprintln!(
            "thumbnail benchmark: original {} bytes, thumbnail {} bytes ({:.1}× smaller)",
            original.len(),
            thumb.len(),
            original.len() as f64 / thumb.len() as f64
        );
        assert!(
            thumb.len() * 4 < original.len(),
            "thumbnail {} should be at least 4× smaller than original {}",
            thumb.len(),
            original.len()
        );
    }

    #[test]
    fn rejects_unsupported_or_invalid_data_without_decoding() {
        assert!(make(b"not an image").is_err());
        assert!(make(b"\0\0\0\x20ftypavif").is_err());
    }
    #[test]
    fn square_logo_crops_the_centre_to_128_pixels_and_rejects_other_formats() {
        // 300×200: red left third, green middle, blue right third. The centre 200×200 is green with a red/blue sliver.
        let source = DynamicImage::ImageRgba8(image::RgbaImage::from_fn(300, 200, |x, _| match x {
            0..=49 => image::Rgba([255, 0, 0, 255]),
            50..=249 => image::Rgba([0, 255, 0, 255]),
            _ => image::Rgba([0, 0, 255, 255]),
        }));
        let mut png = Cursor::new(Vec::new());
        source.write_to(&mut png, ImageFormat::Png).unwrap();
        let logo = image::load_from_memory(&square_logo(png.get_ref()).unwrap()).unwrap().to_rgba8();
        assert_eq!((logo.width(), logo.height()), (LOGO_EDGE, LOGO_EDGE));
        assert_eq!(logo.get_pixel(2, 64).0, [0, 255, 0, 255]);
        assert_eq!(logo.get_pixel(125, 64).0, [0, 255, 0, 255]);

        let mut gif = Cursor::new(Vec::new());
        source.write_to(&mut gif, ImageFormat::Gif).unwrap();
        assert!(square_logo(gif.get_ref()).is_err());
        assert!(square_logo(b"<svg xmlns='http://www.w3.org/2000/svg'/>").is_err());
        assert!(square_logo(b"not an image").is_err());
    }

    #[test]
    fn square_logo_applies_exif_orientation() {
        // A 200×100 JPEG tagged "rotate 90° clockwise" (orientation 6) reads as 100×200: the left half is on top.
        let source = image::RgbImage::from_fn(200, 100, |x, _| if x < 100 { image::Rgb([255, 0, 0]) } else { image::Rgb([0, 0, 255]) });
        let mut jpeg = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(source).write_to(&mut jpeg, ImageFormat::Jpeg).unwrap();
        let mut bytes = jpeg.into_inner();
        // APP1 Exif segment (big-endian TIFF, one IFD entry: Orientation = 6) inserted after SOI.
        let exif: &[u8] = &[
            0xFF, 0xE1, 0x00, 0x22, b'E', b'x', b'i', b'f', 0, 0, b'M', b'M', 0, 0x2A, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0,
            6, 0, 0, 0, 0, 0, 0,
        ];
        bytes.splice(2..2, exif.iter().copied());
        let logo = image::load_from_memory(&square_logo(&bytes).unwrap()).unwrap().to_rgb8();
        let top = logo.get_pixel(64, 5).0;
        let bottom = logo.get_pixel(64, 122).0;
        assert!(top[0] > 200 && top[2] < 60, "top should be red, got {top:?}");
        assert!(bottom[2] > 200 && bottom[0] < 60, "bottom should be blue, got {bottom:?}");
    }

    #[test]
    fn animated_image_detection_distinguishes_static_and_multiframe() {
        use image::{Delay, Frame, codecs::gif::GifEncoder};

        let static_png_img = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(4, 4, image::Rgba([10, 20, 30, 255])));
        let mut png = Cursor::new(Vec::new());
        static_png_img.write_to(&mut png, ImageFormat::Png).unwrap();
        assert!(!is_animated_image(png.get_ref()));

        // Single-frame GIF is not animated.
        let mut gif1 = Cursor::new(Vec::new());
        {
            let mut enc = GifEncoder::new(&mut gif1);
            let frame = Frame::from_parts(
                image::RgbaImage::from_pixel(4, 4, image::Rgba([255, 0, 0, 255])),
                0,
                0,
                Delay::from_numer_denom_ms(100, 1),
            );
            enc.encode_frame(frame).unwrap();
        }
        assert!(!is_animated_image(gif1.get_ref()));

        // Two-frame GIF is animated.
        let mut gif2 = Cursor::new(Vec::new());
        {
            let mut enc = GifEncoder::new(&mut gif2);
            enc.encode_frames([
                Frame::from_parts(
                    image::RgbaImage::from_pixel(4, 4, image::Rgba([255, 0, 0, 255])),
                    0,
                    0,
                    Delay::from_numer_denom_ms(100, 1),
                ),
                Frame::from_parts(
                    image::RgbaImage::from_pixel(4, 4, image::Rgba([0, 255, 0, 255])),
                    0,
                    0,
                    Delay::from_numer_denom_ms(100, 1),
                ),
            ])
            .unwrap();
        }
        assert!(is_animated_image(gif2.get_ref()));
        assert_eq!(animated_mime(gif2.get_ref()), Some("image/gif"));

        // Static WebP is not animated.
        let mut webp = Cursor::new(Vec::new());
        static_png_img.write_to(&mut webp, ImageFormat::WebP).unwrap();
        assert!(!is_animated_image(webp.get_ref()));
    }
    fn noisy(width: u32, height: u32, alpha: Option<u8>) -> DynamicImage {
        let mut state = 0x1234_5678u32;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            (state >> 24) as u8
        };
        DynamicImage::ImageRgba8(image::RgbaImage::from_fn(width, height, |_, _| {
            image::Rgba([next(), next(), next(), alpha.unwrap_or(255)])
        }))
    }

    fn encoded(image: &DynamicImage, format: ImageFormat) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        image.write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }

    #[test]
    fn a_small_tall_image_passes_through_at_full_height() {
        // The tall screenshot case: small in bytes, tall in pixels. The
        // resize trigger is bytes, so it is never shrunk.
        let tall = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(240, 6000, image::Rgba([40, 80, 120, 255])));
        let bytes = encoded(&tall, ImageFormat::Png);
        assert!(bytes.len() <= MAX_PROVIDER_IMAGE_BYTES);
        assert!(resize_oversized(&bytes).is_none());
        assert!(resize_oversized(b"not an image").is_none());
    }

    #[test]
    fn an_oversized_opaque_image_becomes_a_provider_sized_jpeg() {
        let bytes = encoded(&noisy(2200, 1600, None), ImageFormat::Png);
        assert!(bytes.len() > MAX_PROVIDER_IMAGE_BYTES, "fixture is {} bytes", bytes.len());
        let (resized, mime) = resize_oversized(&bytes).unwrap();
        assert_eq!(mime, "image/jpeg");
        assert!(resized.len() <= MAX_PROVIDER_IMAGE_BYTES, "resized is {} bytes", resized.len());
        let decoded = image::load_from_memory(&resized).unwrap();
        assert!(decoded.width() <= 2200 && decoded.height() <= 1600);
        assert!((f64::from(decoded.width()) / f64::from(decoded.height()) - 2200.0 / 1600.0).abs() < 0.02);
    }

    #[test]
    fn an_oversized_transparent_image_stays_png_and_keeps_its_alpha() {
        let bytes = encoded(&noisy(1500, 1100, Some(128)), ImageFormat::Png);
        assert!(bytes.len() > MAX_PROVIDER_IMAGE_BYTES, "fixture is {} bytes", bytes.len());
        let (resized, mime) = resize_oversized(&bytes).unwrap();
        assert_eq!(mime, "image/png");
        assert!(resized.len() <= MAX_PROVIDER_IMAGE_BYTES, "resized is {} bytes", resized.len());
        let decoded = image::load_from_memory(&resized).unwrap().to_rgba8();
        assert_eq!(decoded.get_pixel(0, 0).0[3], 128);
    }

    #[test]
    fn animated_and_undecodable_formats_are_never_flattened_or_converted() {
        // An animated PNG: an acTL chunk ahead of the image data.
        let mut apng = encoded(&noisy(1500, 1100, None), ImageFormat::Png);
        assert!(apng.len() > MAX_PROVIDER_IMAGE_BYTES);
        let mut actl = Vec::new();
        actl.extend_from_slice(&8u32.to_be_bytes());
        actl.extend_from_slice(b"acTL");
        actl.extend_from_slice(&[0; 8]);
        actl.extend_from_slice(&[0; 4]);
        apng.splice(33..33, actl);
        assert!(resize_oversized(&apng).is_none());
        // HEIC has no decoder here, so an oversized one travels as it is
        // until a decoder route is chosen.
        let mut heic = Vec::new();
        heic.extend_from_slice(&16u32.to_be_bytes());
        heic.extend_from_slice(b"ftypheic");
        heic.extend_from_slice(&[0; 4]);
        heic.resize(MAX_PROVIDER_IMAGE_BYTES + 1, 0);
        assert!(resize_oversized(&heic).is_none());
    }

    #[test]
    fn resizing_applies_exif_orientation() {
        use image::ImageEncoder as _;
        let rgb = noisy(2000, 1300, None).to_rgb8();
        let mut jpeg = Cursor::new(Vec::new());
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 100)
            .write_image(rgb.as_raw(), rgb.width(), rgb.height(), image::ExtendedColorType::Rgb8)
            .unwrap();
        let mut bytes = jpeg.into_inner();
        assert!(bytes.len() > MAX_PROVIDER_IMAGE_BYTES, "fixture is {} bytes", bytes.len());
        // APP1 Exif segment tagging orientation 6 (rotate 90 degrees).
        let exif: &[u8] = &[
            0xFF, 0xE1, 0x00, 0x22, b'E', b'x', b'i', b'f', 0, 0, b'M', b'M', 0, 0x2A, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0,
            6, 0, 0, 0, 0, 0, 0,
        ];
        bytes.splice(2..2, exif.iter().copied());
        let (resized, mime) = resize_oversized(&bytes).unwrap();
        assert_eq!(mime, "image/jpeg");
        let decoded = image::load_from_memory(&resized).unwrap();
        assert!(decoded.height() > decoded.width(), "orientation not applied: {}x{}", decoded.width(), decoded.height());
    }
}
