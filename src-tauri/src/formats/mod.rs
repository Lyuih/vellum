pub mod comic;
pub mod epub;
pub mod mobi;

use std::cmp::Ordering;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use image::{DynamicImage, GenericImageView};
use sha2::{Digest, Sha256};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Fast content-based book ID (`bk_<16hex>`) for uploaded files (hashes full file <= 32MB,
/// or size + head/mid/tail 1MB slices for very large archives).
pub fn hash_file_id(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("open for hash: {e}"))?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let mut hasher = Sha256::new();
    hasher.update(b"file:");
    hasher.update(len.to_le_bytes());

    if len <= 32 * 1024 * 1024 {
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
    } else {
        const CHUNK: usize = 1024 * 1024;
        let mut buf = vec![0u8; CHUNK];
        for offset in [0u64, len / 2, len.saturating_sub(CHUNK as u64)] {
            file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            hasher.update(&buf[..n]);
        }
    }
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    Ok(format!("bk_{hex}"))
}

/// Content-based book ID for an imported comic image folder (hashes sorted image names, sizes, and first image).
pub fn hash_image_dir_id(dir: &Path, sorted_files: &[(String, std::path::PathBuf)]) -> Result<String, String> {
    let mut hasher = Sha256::new();
    hasher.update(b"dir:");
    if let Some(name) = dir.file_name().and_then(|s| s.to_str()) {
        hasher.update(name.as_bytes());
    }
    for (name, p) in sorted_files {
        hasher.update(name.as_bytes());
        let len = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        hasher.update(len.to_le_bytes());
    }
    if let Some((_, first)) = sorted_files.first() {
        if let Ok(mut f) = File::open(first) {
            let mut buf = vec![0u8; 256 * 1024];
            if let Ok(n) = f.read(&mut buf) {
                hasher.update(&buf[..n]);
            }
        }
    }
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    Ok(format!("bk_{hex}"))
}

pub fn pretty_stem_from_name(file_name: &str) -> String {
    Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name)
        .replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn is_hidden_segment(seg: &str) -> bool {
    seg.is_empty() || seg.starts_with('.') || seg.eq_ignore_ascii_case("__MACOSX") || seg.eq_ignore_ascii_case("thumbs.db")
}

pub fn is_hidden_rel_path(path: &str) -> bool {
    path.replace('\\', "/").split('/').any(|s| !s.is_empty() && is_hidden_segment(s))
}

pub fn is_image_ext(path: &str) -> bool {
    let low = path.to_ascii_lowercase();
    low.ends_with(".jpg")
        || low.ends_with(".jpeg")
        || low.ends_with(".png")
        || low.ends_with(".webp")
        || low.ends_with(".gif")
        || low.ends_with(".bmp")
}

/// Natural numeric-aware comparison ("ch2/10.jpg" > "ch2/2.jpg").
pub fn nat_cmp(a: &str, b: &str) -> Ordering {
    let mut ia = a.chars().peekable();
    let mut ib = b.chars().peekable();
    loop {
        match (ia.peek(), ib.peek()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(&ca), Some(&cb)) if ca.is_ascii_digit() && cb.is_ascii_digit() => {
                let mut sa = String::new();
                while let Some(&c) = ia.peek() {
                    if c.is_ascii_digit() {
                        sa.push(c);
                        ia.next();
                    } else {
                        break;
                    }
                }
                let mut sb = String::new();
                while let Some(&c) = ib.peek() {
                    if c.is_ascii_digit() {
                        sb.push(c);
                        ib.next();
                    } else {
                        break;
                    }
                }
                let na = sa.trim_start_matches('0');
                let nb = sb.trim_start_matches('0');
                let ord = na.len().cmp(&nb.len()).then_with(|| na.cmp(nb)).then_with(|| sa.len().cmp(&sb.len()));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(&ca), Some(&cb)) => {
                let ord = ca.to_ascii_lowercase().cmp(&cb.to_ascii_lowercase());
                if ord != Ordering::Equal {
                    return ord;
                }
                ia.next();
                ib.next();
            }
        }
    }
}

pub fn nat_path_cmp(a: &str, b: &str) -> Ordering {
    let pa: Vec<&str> = a.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    let pb: Vec<&str> = b.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    for (sa, sb) in pa.iter().zip(pb.iter()) {
        let o = nat_cmp(sa, sb);
        if o != Ordering::Equal {
            return o;
        }
    }
    pa.len().cmp(&pb.len())
}

/// Sample a thumbnail to determine an aesthetically balanced cover spine color (hex) and color vs mono flag.
pub fn analyze_image_palette(img: &DynamicImage) -> (String, bool) {
    let small = img.thumbnail(48, 48).to_rgb8();
    let (w, h) = small.dimensions();
    let mut r_sum = 0f64;
    let mut g_sum = 0f64;
    let mut b_sum = 0f64;
    let mut weight_sum = 0f64;
    let mut colorful = 0usize;
    let total = (w * h).max(1) as usize;

    for pixel in small.pixels() {
        let r = pixel[0] as f64 / 255.0;
        let g = pixel[1] as f64 / 255.0;
        let b = pixel[2] as f64 / 255.0;
        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        let l = (max + min) * 0.5;
        let d = max - min;
        let s = if d < 1e-6 { 0.0 } else { d / (1.0 - (2.0 * l - 1.0).abs()) };
        if s > 0.22 && l > 0.08 && l < 0.94 {
            colorful += 1;
        }
        // Favor moderately saturated, mid-dark pixels for rich book spine colors
        if l < 0.92 {
            let wt = 0.25 + s * 1.4;
            r_sum += r * wt;
            g_sum += g * wt;
            b_sum += b * wt;
            weight_sum += wt;
        }
    }

    let hex = if weight_sum > 0.0 {
        let r = ((r_sum / weight_sum) * 255.0).clamp(32.0, 200.0) as u8;
        let g = ((g_sum / weight_sum) * 255.0).clamp(32.0, 200.0) as u8;
        let b = ((b_sum / weight_sum) * 255.0).clamp(32.0, 200.0) as u8;
        format!("#{r:02x}{g:02x}{b:02x}")
    } else {
        "#384843".to_string()
    };
    let is_color = (colorful as f64 / total as f64) > 0.1;
    (hex, is_color)
}

/// Save a crisp JPEG cover thumbnail into `dest` (max 640px wide), cropping front half for wraparound covers.
pub fn save_cover_thumbnail(bytes: &[u8], crop_front_half: Option<bool>, dest: &Path) -> Result<(String, bool), String> {
    let img = image::load_from_memory(bytes).map_err(|e| format!("decode cover: {e}"))?;
    let (w, h) = img.dimensions();
    let cropped = match crop_front_half {
        Some(true) => img.crop_imm(w / 2, 0, w - w / 2, h), // RTL manga wraparound front cover = right half
        Some(false) => img.crop_imm(0, 0, w / 2, h),        // LTR wraparound front cover = left half
        None => img,
    };
    let (hex, is_color) = analyze_image_palette(&cropped);
    let thumb = cropped.thumbnail(640, 960);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    thumb
        .to_rgb8()
        .save_with_format(dest, image::ImageFormat::Jpeg)
        .map_err(|e| format!("save cover jpg: {e}"))?;
    Ok((hex, is_color))
}
