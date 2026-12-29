//! Sidebar project marks. Only the owning daemon reads the checkout; clients get a small decoded PNG, never source SVG.
use crate::{files, link_icon};
use std::io::Read;
use std::path::Path;

const CANDIDATES: &[&str] = &[
    "favicon.svg",
    "favicon.ico",
    "favicon.png",
    "public/favicon.svg",
    "public/favicon.ico",
    "public/favicon.png",
    "web/public/favicon.svg",
    "web/public/favicon.ico",
    "web/public/favicon.png",
    "apps/web/public/favicon.svg",
    "apps/web/public/favicon.ico",
    "apps/web/public/favicon.png",
    "app/favicon.ico",
    "app/favicon.png",
    "app/icon.svg",
    "app/icon.png",
    "app/icon.ico",
    "src/favicon.ico",
    "src/favicon.svg",
    "src/app/favicon.ico",
    "src/app/icon.svg",
    "src/app/icon.png",
    "assets/icon.svg",
    "assets/icon.png",
    "assets/logo.svg",
    "assets/logo.png",
    ".idea/icon.svg",
    "icon.svg",
    "icon.png",
    "logo.svg",
    "logo.png",
];

/// Checked only after every candidate above and any declared entry-page icon,
/// so a project that already shows an icon never changes icon.
const FALLBACK_CANDIDATES: &[&str] = &["static/favicon.svg", "static/favicon.ico", "static/favicon.png", "src/lib/assets/favicon.svg"];

fn read(root: &Path, path: &str, limit: usize) -> Option<Vec<u8>> {
    let target = files::resolve(root, path).ok()?;
    let file = files::open_verified_read(root, &target).ok()?;
    let size = file.metadata().ok()?.len();
    if size > limit as u64 {
        return None;
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(limit as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= limit).then_some(bytes)
}

fn decode(root: &Path, path: &str) -> Option<link_icon::SiteIcons> {
    let bytes = read(root, path, link_icon::MAX_BYTES)?;
    let (light, dark) = if link_icon::is_svg(&bytes) {
        let (light, dark) = link_icon::svg_variants(std::str::from_utf8(&bytes).ok()?);
        (link_icon::decode(light.as_bytes())?, dark.and_then(|svg| link_icon::decode(svg.as_bytes())))
    } else {
        (link_icon::decode(&bytes)?, None)
    };
    Some(link_icon::SiteIcons { light, dark })
}

pub(crate) fn load(root: &Path) -> Option<link_icon::SiteIcons> {
    if let Some(icon) = CANDIDATES.iter().find_map(|path| decode(root, path)) {
        return Some(icon);
    }
    if let Some(name) = root.file_name().and_then(|name| name.to_str())
        && let Some(icon) = decode(root, &format!("assets/{name}/favicon.ico"))
    {
        return Some(icon);
    }
    // Resolve local HTML declarations only. Never follow URLs or run project code to find a mark.
    for base in ["", "public/", "src/", "web/", "apps/web/"] {
        let Some(bytes) = read(root, &format!("{base}index.html"), 128 * 1024) else { continue };
        let Ok(html) = std::str::from_utf8(&bytes) else { continue };
        for link in link_icon::icon_links(html).iter().take(4) {
            let href = link.href.split(['?', '#']).next()?.trim().to_string();
            // A declared href is a URL path, so a folder or file name with a
            // space or non-ASCII text arrives percent-encoded. Try the literal
            // spelling first, then the decoded one, with the same guards on
            // both so an encoded parent step stays outside.
            let mut spellings = vec![href.clone()];
            if let Some(decoded) = crate::previews::percent_decode(&href).filter(|decoded| *decoded != href) {
                spellings.push(decoded);
            }
            for href in &spellings {
                if href.starts_with("//") || href.contains([':', '\\']) || href.split('/').any(|part| part == "..") {
                    continue;
                }
                let path = href.trim_start_matches('/').trim_start_matches("./");
                let image = path.rsplit_once('.').is_some_and(|(_, ext)| {
                    ["svg", "ico", "png", "webp", "jpg", "jpeg", "gif"].iter().any(|kind| ext.eq_ignore_ascii_case(kind))
                });
                if !image {
                    continue;
                }
                let parent = if href.starts_with('/') { "" } else { base };
                if let Some(icon) = decode(root, &format!("{parent}{path}")).or_else(|| decode(root, &format!("public/{path}"))) {
                    return Some(icon);
                }
            }
        }
    }
    // Flutter's generated placeholder should not outrank a declared mark.
    if let Some(icon) = decode(root, "web/favicon.png") {
        return Some(icon);
    }
    FALLBACK_CANDIDATES.iter().find_map(|path| decode(root, path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn project_icon_skips_broken_candidates_and_rejects_outside_links() {
        let base = std::env::temp_dir().join(format!("koko-project-icon-{}", uuid::Uuid::new_v4()));
        let root = base.join("project");
        fs::create_dir_all(root.join("public")).unwrap();
        let mark = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>"#;
        fs::write(base.join("outside.svg"), mark).unwrap();
        fs::write(root.join("favicon.ico"), b"bad icon").unwrap();
        fs::write(root.join("favicon.png"), vec![0; link_icon::MAX_BYTES + 1]).unwrap();
        fs::write(root.join("index.html"), r#"<link rel="icon" href="../outside.svg">"#).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(base.join("outside.svg"), root.join("favicon.svg")).unwrap();
        assert!(load(&root).is_none());
        fs::write(root.join("index.html"), r#"<link rel="shortcut icon" href="/brand.svg?v=3">"#).unwrap();
        fs::write(root.join("public/brand.svg"), mark).unwrap();
        let declared = load(&root).unwrap().light;
        assert!(declared.png.starts_with(b"\x89PNG"));
        fs::write(root.join("public/favicon.svg"), mark.replace("<circle", "<circle fill='white' ")).unwrap();
        assert!(load(&root).unwrap().light.tone.luminance > declared.tone.luminance);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn project_icon_reads_an_encoded_declared_href_with_an_uppercase_extension() {
        let base = std::env::temp_dir().join(format!("koko-project-icon-{}", uuid::Uuid::new_v4()));
        let root = base.join("project");
        let mark = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>"#;
        fs::create_dir_all(root.join("public/my brand")).unwrap();
        fs::write(base.join("outside.svg"), mark).unwrap();
        // An encoded parent step is still a step outside the project.
        fs::write(root.join("index.html"), r#"<link rel="icon" href="%2e%2e%2foutside.svg">"#).unwrap();
        assert!(load(&root).is_none());
        fs::write(root.join("public/my brand/café mark.SVG"), mark).unwrap();
        fs::write(root.join("index.html"), r#"<link rel="icon" href="/my%20brand/caf%C3%A9%20mark.SVG?v=3">"#).unwrap();
        assert!(load(&root).unwrap().light.png.starts_with(b"\x89PNG"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn project_icon_falls_back_to_static_and_lib_assets_without_outranking_declared() {
        let base = std::env::temp_dir().join(format!("koko-project-icon-{}", uuid::Uuid::new_v4()));
        let root = base.join("project");
        let dark = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>"#;
        let light = dark.replace("<circle", "<circle fill='white' ");
        let luminance = |root: &Path| load(root).unwrap().light.tone.luminance;

        fs::create_dir_all(root.join("src/lib/assets")).unwrap();
        fs::write(root.join("src/lib/assets/favicon.svg"), dark).unwrap();
        assert!(luminance(&root) < 0.5, "src/lib/assets/favicon.svg alone resolves");

        fs::create_dir_all(root.join("static")).unwrap();
        fs::write(root.join("static/favicon.svg"), &light).unwrap();
        assert!(luminance(&root) > 0.5, "static/favicon.svg alone resolves and outranks src/lib/assets");

        fs::create_dir_all(root.join("public")).unwrap();
        fs::write(root.join("index.html"), r#"<link rel="icon" href="/brand.svg">"#).unwrap();
        fs::write(root.join("public/brand.svg"), dark).unwrap();
        assert!(luminance(&root) < 0.5, "a declared entry-page icon keeps winning over static/favicon.svg");

        fs::remove_file(root.join("index.html")).unwrap();
        fs::remove_file(root.join("public/brand.svg")).unwrap();
        fs::write(root.join("static/favicon.svg"), b"bad icon").unwrap();
        fs::write(root.join("static/favicon.ico"), &light).unwrap();
        assert!(luminance(&root) > 0.5, "a broken static/favicon.svg falls through to static/favicon.ico");
        fs::write(root.join("static/favicon.ico"), b"bad icon").unwrap();
        fs::remove_file(root.join("src/lib/assets/favicon.svg")).unwrap();
        fs::write(root.join("static/favicon.png"), dark).unwrap();
        assert!(luminance(&root) < 0.5, "a broken static/favicon.ico falls through to static/favicon.png");

        fs::remove_dir_all(base).unwrap();
    }
}
