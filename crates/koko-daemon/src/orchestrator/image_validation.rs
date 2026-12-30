//! Byte-level validation for images on their way to a model (issue #535).
//!
//! An attachment's name and reported media type come from the client, which
//! classifies by extension: an empty `.png`, a text file renamed `.jpg`, or a
//! large-file-storage pointer left by an unfetched checkout all arrive
//! claiming to be images. Inlining those bytes hands the provider a request
//! it rejects with an opaque media error, and the bad block can stay in
//! history failing later turns. So the exact bytes about to be sent are
//! checked here: the format is sniffed from the content (the real format
//! wins over the name), and formats with a decoder in the tree are fully
//! decoded, so a valid header with corrupt pixel data is caught too.
//! AVIF and HEIC have no decoder in the tree; their container structure is
//! walked instead, which still rejects header-only and truncated files.
//! A failure becomes a readable text part naming only the file, so nothing
//! undecodable reaches the model or the stored message, and the same file
//! can be attached again once it is fixed.

use image::AnimationDecoder as _;
use image::codecs::gif::GifDecoder;
use image::codecs::png::PngDecoder;
use image::codecs::webp::WebPDecoder;
use image::{ColorType, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

/// Decoded-pixel budget for one image. Uploads cap at 50 MB; a small file
/// can still expand enormously, and validation must not become the way a
/// decompression bomb reaches the daemon. An image past the budget is
/// refused in words instead of being sent for the provider to reject.
const MAX_DECODE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_DIMENSION: u32 = 32_768;
/// Animated formats decode every frame; bound the work the same way.
const MAX_FRAMES: usize = 10_000;

/// Why an image's bytes cannot be sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageProblem {
    Empty,
    /// A large-file-storage pointer: the checkout never fetched the file.
    Pointer,
    /// No supported image format in the bytes at all.
    NotImage,
    /// A supported format's header, but the rest does not decode.
    Corrupt,
    /// Decodes to more than the validation budget allows.
    TooLarge,
}

impl ImageProblem {
    fn describe(self) -> &'static str {
        match self {
            Self::Empty => "the file is empty",
            Self::Pointer => "it is a large-file-storage pointer, not the image itself; fetch the real file first, then attach it again",
            Self::NotImage => "it does not contain a supported image (PNG, JPEG, GIF, WebP, AVIF or HEIC)",
            Self::Corrupt => "it is corrupt or truncated and could not be decoded",
            Self::TooLarge => "it is too large to send as an image",
        }
    }
}

/// The text part that stands in for an image that cannot be sent. It names
/// only the file (never a path), so the model and the person both read what
/// went wrong and the session carries on without the bad block.
pub(crate) fn error_text(name: Option<&str>, problem: ImageProblem) -> String {
    let label = name.map(file_label).filter(|label| !label.is_empty());
    match label {
        Some(label) => format!("[attached image {label} could not be sent: {}.]", problem.describe()),
        None => format!("[attached image could not be sent: {}.]", problem.describe()),
    }
}

/// A file name safe to show in a message: basename only, no brackets or
/// line breaks, bounded.
fn file_label(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    base.chars().filter(|c| !matches!(c, '[' | ']' | '\n' | '\r')).take(120).collect::<String>().trim().to_string()
}

/// Whether an attachment claims to be an image the model path would inline:
/// a supported image media type, or a name whose extension is one. SVG is
/// deliberately absent: it is not an attachment type clients send to models,
/// and it keeps travelling as a file the agent can read.
pub(crate) fn claims_image(name: &str, media_type: &str) -> bool {
    let base = media_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if matches!(
        base.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/jpg"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "image/heic"
            | "image/heif"
            | "image/bmp"
            | "image/tiff"
    ) {
        return true;
    }
    let extension = std::path::Path::new(name).extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase();
    matches!(extension.as_str(), "png" | "jpg" | "jpeg" | "jfif" | "gif" | "webp" | "avif" | "heic" | "heif" | "bmp" | "tif" | "tiff")
}

/// The real media type of `bytes` once they are known to decode, or why
/// they cannot be sent. BMP and TIFF report their real type here; the send
/// path converts those to PNG, as uploads already do.
pub(crate) fn validate(bytes: &[u8]) -> Result<&'static str, ImageProblem> {
    if bytes.is_empty() {
        return Err(ImageProblem::Empty);
    }
    if is_pointer(bytes) {
        return Err(ImageProblem::Pointer);
    }
    if let Some(mime) = iso_bmff_image(bytes) {
        return validate_iso_bmff(bytes).map(|()| mime);
    }
    let format = image::guess_format(bytes).map_err(|_| ImageProblem::NotImage)?;
    let mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Gif => "image/gif",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Bmp => "image/bmp",
        ImageFormat::Tiff => "image/tiff",
        // A format the tree can decode but attachments do not send to
        // models (ICO, PNM, …) is not a supported image here.
        _ => return Err(ImageProblem::NotImage),
    };
    decode_fully(bytes, format)?;
    Ok(mime)
}

/// A large-file-storage pointer file: a small text stub whose first line
/// names the pointer format, left where the real file belongs until the
/// checkout fetches it.
fn is_pointer(bytes: &[u8]) -> bool {
    bytes.starts_with(b"version https://git-lfs.github.com/spec/v1")
}

/// Decode the exact bytes, every frame of an animated image included, so
/// corrupt pixel data behind a valid header is rejected here.
fn decode_fully(bytes: &[u8], format: ImageFormat) -> Result<(), ImageProblem> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    match format {
        ImageFormat::Png => {
            // The still decode reads the default image only. An animated
            // PNG keeps its later frames in `fdAT` chunks that decode never
            // touches, so a corrupt later frame would reach the model
            // unchecked, unlike GIF and WebP below. Decode every frame too.
            // Sixteen-bit animation is the exception: the frame decoder
            // cannot composite it, and a valid file must not be refused
            // for a decoder limit, so those keep the still decode only.
            let decoder = PngDecoder::with_limits(Cursor::new(bytes), limits.clone()).map_err(|error| match error {
                image::ImageError::Limits(_) => ImageProblem::TooLarge,
                _ => ImageProblem::Corrupt,
            })?;
            let (width, height) = decoder.dimensions();
            if width == 0 || height == 0 {
                return Err(ImageProblem::Corrupt);
            }
            if decoder.total_bytes() > MAX_DECODE_BYTES {
                return Err(ImageProblem::TooLarge);
            }
            let animated = decoder.is_apng().unwrap_or(false);
            let deep = matches!(decoder.color_type(), ColorType::L16 | ColorType::La16 | ColorType::Rgb16 | ColorType::Rgba16);
            DynamicImage::from_decoder(decoder).map_err(|error| match error {
                image::ImageError::Limits(_) => ImageProblem::TooLarge,
                _ => ImageProblem::Corrupt,
            })?;
            if animated && !deep {
                let decoder = PngDecoder::with_limits(Cursor::new(bytes), limits).map_err(|_| ImageProblem::Corrupt)?;
                let frames = decoder.apng().map_err(|_| ImageProblem::Corrupt)?.into_frames();
                decode_frames(frames)?;
            }
            Ok(())
        }
        ImageFormat::Gif => {
            let mut decoder = GifDecoder::new(Cursor::new(bytes)).map_err(|_| ImageProblem::Corrupt)?;
            decoder.set_limits(limits).map_err(|_| ImageProblem::TooLarge)?;
            decode_frames(decoder.into_frames())
        }
        ImageFormat::WebP => {
            let mut decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(|_| ImageProblem::Corrupt)?;
            decoder.set_limits(limits).map_err(|_| ImageProblem::TooLarge)?;
            if decoder.has_animation() {
                decode_frames(decoder.into_frames())
            } else {
                // A still WebP has no frame stream; decode the image itself.
                let (width, height) = decoder.dimensions();
                if width == 0 || height == 0 {
                    return Err(ImageProblem::Corrupt);
                }
                if decoder.total_bytes() > MAX_DECODE_BYTES {
                    return Err(ImageProblem::TooLarge);
                }
                DynamicImage::from_decoder(decoder).map_err(|error| match error {
                    image::ImageError::Limits(_) => ImageProblem::TooLarge,
                    _ => ImageProblem::Corrupt,
                })?;
                Ok(())
            }
        }
        _ => {
            let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|_| ImageProblem::NotImage)?;
            reader.limits(limits);
            let decoder = reader.into_decoder().map_err(|_| ImageProblem::Corrupt)?;
            let (width, height) = decoder.dimensions();
            if width == 0 || height == 0 {
                return Err(ImageProblem::Corrupt);
            }
            if decoder.total_bytes() > MAX_DECODE_BYTES {
                return Err(ImageProblem::TooLarge);
            }
            DynamicImage::from_decoder(decoder).map_err(|error| match error {
                image::ImageError::Limits(_) => ImageProblem::TooLarge,
                _ => ImageProblem::Corrupt,
            })?;
            Ok(())
        }
    }
}

fn decode_frames(frames: image::Frames<'_>) -> Result<(), ImageProblem> {
    let mut decoded: u64 = 0;
    let mut count = 0usize;
    for frame in frames {
        let frame = frame.map_err(|error| match error {
            image::ImageError::Limits(_) => ImageProblem::TooLarge,
            _ => ImageProblem::Corrupt,
        })?;
        count += 1;
        decoded += u64::from(frame.buffer().width()) * u64::from(frame.buffer().height()) * 4;
        if count > MAX_FRAMES || decoded > MAX_DECODE_BYTES {
            return Err(ImageProblem::TooLarge);
        }
    }
    if count == 0 {
        return Err(ImageProblem::Corrupt);
    }
    Ok(())
}

/// The media type an ISO-BMFF image brand claims, if the bytes start with
/// an `ftyp` box naming one.
fn iso_bmff_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 16 || &bytes[4..8] != b"ftyp" {
        return None;
    }
    match &bytes[8..12] {
        b"avif" | b"avis" | b"avio" => Some("image/avif"),
        b"heic" | b"heix" | b"hevc" | b"heim" | b"heis" | b"hevm" | b"hevs" | b"mif1" | b"mif2" | b"msf1" => Some("image/heic"),
        _ => None,
    }
}

/// Walk the top-level boxes of an AVIF/HEIC file: they must tile the file
/// exactly, and the image data (`mdat`) and its description (`meta`) must
/// both be present. A header-only or truncated file fails here even though
/// no pixel decoder for these formats is in the tree.
fn validate_iso_bmff(bytes: &[u8]) -> Result<(), ImageProblem> {
    let mut offset = 0usize;
    let (mut meta, mut mdat) = (false, false);
    while offset < bytes.len() {
        let header = bytes.get(offset..offset + 8).ok_or(ImageProblem::Corrupt)?;
        let size = u32::from_be_bytes(header[..4].try_into().unwrap()) as u64;
        let kind = &header[4..8];
        let (box_len, payload_at) = match size {
            1 => {
                let large = bytes.get(offset + 8..offset + 16).ok_or(ImageProblem::Corrupt)?;
                (u64::from_be_bytes(large.try_into().unwrap()), offset + 16)
            }
            0 => ((bytes.len() - offset) as u64, offset + 8),
            size => (size, offset + 8),
        };
        let end = offset.checked_add(usize::try_from(box_len).map_err(|_| ImageProblem::Corrupt)?).ok_or(ImageProblem::Corrupt)?;
        if end > bytes.len() || end <= payload_at && kind != b"free" {
            return Err(ImageProblem::Corrupt);
        }
        match kind {
            b"meta" => meta = true,
            b"mdat" => mdat = end > payload_at,
            _ => {}
        }
        offset = end;
    }
    if offset != bytes.len() || !meta || !mdat {
        return Err(ImageProblem::Corrupt);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
    use std::io::Cursor;

    fn encoded(format: ImageFormat) -> Vec<u8> {
        let source = DynamicImage::ImageRgba8(RgbaImage::from_pixel(24, 16, Rgba([200, 40, 90, 255])));
        let mut bytes = Cursor::new(Vec::new());
        source.write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }

    #[test]
    fn valid_images_report_their_real_format() {
        for (format, mime) in [
            (ImageFormat::Png, "image/png"),
            (ImageFormat::Jpeg, "image/jpeg"),
            (ImageFormat::Gif, "image/gif"),
            (ImageFormat::WebP, "image/webp"),
            (ImageFormat::Bmp, "image/bmp"),
            (ImageFormat::Tiff, "image/tiff"),
        ] {
            assert_eq!(validate(&encoded(format)), Ok(mime), "{format:?}");
        }
        // The real format wins over the name it arrived with.
        assert!(claims_image("photo.png", "image/png"));
        assert_eq!(validate(&encoded(ImageFormat::Jpeg)), Ok("image/jpeg"));
    }

    #[test]
    fn empty_text_and_pointer_files_are_named_for_what_they_are() {
        assert_eq!(validate(b""), Err(ImageProblem::Empty));
        assert_eq!(validate(b"just some notes, renamed\n"), Err(ImageProblem::NotImage));
        let pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 1234\n";
        assert_eq!(validate(pointer), Err(ImageProblem::Pointer));
        assert!(error_text(Some("empty.png"), ImageProblem::Empty).contains("empty.png"));
        assert!(error_text(Some("shot.png"), ImageProblem::Pointer).contains("fetch the real file first"));
        // Filename only, never a path.
        let text = error_text(Some("/home/me/private/shot.png"), ImageProblem::Corrupt);
        assert!(text.contains("shot.png") && !text.contains("/home/me"), "{text}");
    }

    #[test]
    fn a_valid_header_with_corrupt_pixels_is_rejected() {
        // Header only: signature and IHDR, nothing after.
        assert_eq!(validate(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"), Err(ImageProblem::Corrupt));
        // A whole PNG with its pixel data scrambled.
        let mut png = encoded(ImageFormat::Png);
        let mid = png.len() / 2;
        for byte in &mut png[mid..mid + 8] {
            *byte ^= 0xff;
        }
        assert_eq!(validate(&png), Err(ImageProblem::Corrupt));
        // Truncated JPEG and GIF.
        let jpeg = encoded(ImageFormat::Jpeg);
        assert_eq!(validate(&jpeg[..jpeg.len() / 3]), Err(ImageProblem::Corrupt));
        let gif = encoded(ImageFormat::Gif);
        assert_eq!(validate(&gif[..gif.len() - 4]), Err(ImageProblem::Corrupt));
    }

    fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = (payload.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        let mut crc = 0xffff_ffffu32;
        for byte in kind.iter().chain(payload) {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = if crc & 1 == 1 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
            }
        }
        out.extend_from_slice(&(!crc).to_be_bytes());
        out
    }

    fn stored_zlib(raw: &[u8]) -> Vec<u8> {
        let mut out = vec![0x78, 0x01, 0x01];
        out.extend_from_slice(&(raw.len() as u16).to_le_bytes());
        out.extend_from_slice(&(!(raw.len() as u16)).to_le_bytes());
        out.extend_from_slice(raw);
        let (mut a, mut b) = (1u32, 0u32);
        for byte in raw {
            a = (a + u32::from(*byte)) % 65_521;
            b = (b + a) % 65_521;
        }
        out.extend_from_slice(&((b << 16) | a).to_be_bytes());
        out
    }

    fn frame_control(sequence: u32) -> Vec<u8> {
        let mut payload = sequence.to_be_bytes().to_vec();
        for value in [2u32, 2, 0, 0] {
            payload.extend_from_slice(&value.to_be_bytes());
        }
        payload.extend_from_slice(&[0, 1, 0, 10, 0, 0]);
        payload
    }

    /// A two-frame animated PNG whose second frame carries `second` as its
    /// zlib stream, so a test can corrupt that frame alone.
    fn apng(second: &[u8]) -> Vec<u8> {
        let row = [0u8, 200, 40, 90, 255, 200, 40, 90, 255];
        let raw: Vec<u8> = row.iter().chain(&row).copied().collect();
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend(chunk(b"IHDR", &[0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]));
        bytes.extend(chunk(b"acTL", &[0, 0, 0, 2, 0, 0, 0, 0]));
        bytes.extend(chunk(b"fcTL", &frame_control(0)));
        bytes.extend(chunk(b"IDAT", &stored_zlib(&raw)));
        bytes.extend(chunk(b"fcTL", &frame_control(1)));
        let mut fdat = 2u32.to_be_bytes().to_vec();
        fdat.extend_from_slice(second);
        bytes.extend(chunk(b"fdAT", &fdat));
        bytes.extend(chunk(b"IEND", &[]));
        bytes
    }

    #[test]
    fn a_corrupt_later_apng_frame_is_rejected() {
        let row = [0u8, 40, 90, 200, 255, 40, 90, 200, 255];
        let raw: Vec<u8> = row.iter().chain(&row).copied().collect();
        assert_eq!(validate(&apng(&stored_zlib(&raw))), Ok("image/png"));
        // The default image still decodes; only the second frame is broken.
        let mut broken = stored_zlib(&raw);
        broken.truncate(broken.len() / 2);
        assert_eq!(validate(&apng(&broken)), Err(ImageProblem::Corrupt));
    }

    fn bmff(brand: &[u8; 4], boxes: &[(&[u8; 4], &[u8])]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut push = |kind: &[u8; 4], payload: &[u8]| {
            bytes.extend_from_slice(&((payload.len() + 8) as u32).to_be_bytes());
            bytes.extend_from_slice(kind);
            bytes.extend_from_slice(payload);
        };
        let mut ftyp = brand.to_vec();
        ftyp.extend_from_slice(&[0, 0, 0, 0]);
        push(b"ftyp", &ftyp);
        for (kind, payload) in boxes {
            push(kind, payload);
        }
        bytes
    }

    #[test]
    fn avif_and_heic_containers_must_be_whole() {
        let avif = bmff(b"avif", &[(b"meta", &[0; 16]), (b"mdat", &[1; 32])]);
        assert_eq!(validate(&avif), Ok("image/avif"));
        let heic = bmff(b"heic", &[(b"meta", &[0; 16]), (b"mdat", &[1; 32])]);
        assert_eq!(validate(&heic), Ok("image/heic"));
        // Header only, missing image data, and a box running past the end.
        assert_eq!(validate(&bmff(b"avif", &[])), Err(ImageProblem::Corrupt));
        assert_eq!(validate(&bmff(b"avif", &[(b"meta", &[0; 16])])), Err(ImageProblem::Corrupt));
        let mut truncated = avif.clone();
        truncated.truncate(truncated.len() - 8);
        assert_eq!(validate(&truncated), Err(ImageProblem::Corrupt));
    }

    #[test]
    fn claims_follow_the_name_or_the_reported_type_but_never_svg() {
        assert!(claims_image("photo.png", "application/octet-stream"));
        assert!(claims_image("photo", "image/jpeg"));
        assert!(claims_image("scan.jfif", "application/octet-stream"));
        assert!(!claims_image("diagram.svg", "image/svg+xml"));
        assert!(!claims_image("notes.md", "text/markdown"));
        assert!(!claims_image("clip.mp4", "video/mp4"));
    }
}
