//! Uploaded asset intake: turning raw image bytes into a message part and
//! picking the file extension an uploaded asset is handed over under.
//! Moved verbatim from the parent module; behavior is unchanged.

use super::{ContentPart, image_validation};

/// One image part from raw bytes: the image itself under its real media
/// type when the bytes decode, a readable text error naming only the file
/// when they do not (#535). BMP and TIFF become PNG, as uploads already do,
/// since providers do not take them. An oversized still shrinks to a
/// provider-sized copy (#257): uploads already store that copy, and this
/// covers inline images and assets stored before resizing existed, so no
/// route hands a provider an image it rejects for size alone.
pub(super) fn validated_image_part(name: Option<&str>, bytes: Vec<u8>) -> ContentPart {
    use base64::Engine;
    let image_part = |bytes: Vec<u8>, mime: &str| ContentPart::Image {
        media_type: mime.into(),
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
    };
    match image_validation::validate(&bytes) {
        Ok("image/bmp" | "image/tiff") => match crate::thumbnail::portable_png(&bytes) {
            Some(png) => match crate::thumbnail::resize_oversized(&png) {
                Some((resized, mime)) => image_part(resized, mime),
                None => image_part(png, "image/png"),
            },
            None => ContentPart::Text { text: image_validation::error_text(name, image_validation::ImageProblem::Corrupt) },
        },
        Ok(mime) => match crate::thumbnail::resize_oversized(&bytes) {
            Some((resized, resized_mime)) => image_part(resized, resized_mime),
            None => image_part(bytes, mime),
        },
        Err(problem) => ContentPart::Text { text: image_validation::error_text(name, problem) },
    }
}

/// The file extension for an uploaded asset: a validated image's real type, else its name's own (short and
/// alphanumeric), else one for its media type. A `.jfif` name is handed over as `.jpg`: agents tell a file's
/// kind by its extension, and the bytes are JPEG.
pub(super) fn asset_extension(name: &str, media_type: &str) -> Option<String> {
    // A validated image's real type beats its name (#535): a JPEG saved as
    // `.png` is handed over as `.jpg`, the extension agents read it by.
    // Media types are case insensitive, so `IMAGE/JPEG` names the same real
    // type as `image/jpeg` and must still beat the name's own extension.
    let media_type = media_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let by_type = match media_type.as_str() {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/avif" => Some("avif"),
        "image/heic" => Some("heic"),
        _ => None,
    };
    if let Some(ext) = by_type {
        return Some(ext.into());
    }
    let own = std::path::Path::new(name).extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase);
    if let Some(ext) = own.filter(|ext| (1..=5).contains(&ext.len()) && ext.chars().all(|c| c.is_ascii_alphanumeric())) {
        return Some(if ext == "jfif" { "jpg".into() } else { ext });
    }
    let ext = match media_type.as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/heic" => "heic",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        _ => return None,
    };
    Some(ext.into())
}

#[cfg(test)]
mod tests {
    use super::asset_extension;

    #[test]
    fn a_media_type_in_another_case_still_names_the_real_type() {
        assert_eq!(asset_extension("Shot.PNG", "IMAGE/JPEG").as_deref(), Some("jpg"), "the real type beats the name in any case");
        assert_eq!(asset_extension("attachment", "Application/PDF").as_deref(), Some("pdf"));
        assert_eq!(asset_extension("attachment", "Text/Plain; charset=utf-8").as_deref(), Some("txt"));
    }
}
