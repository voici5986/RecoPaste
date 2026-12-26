//! 独立预览窗口的临时 PNG。只读取原图，不写入列表缩略图或持久缓存。
use crate::core::{read_request::ReadFlag, AppError, Result};
use std::{fs::File, io::BufReader, path::Path, sync::LazyLock};

const MAX_EDGE: u32 = 131_072;
const MAX_PIXELS: u64 = 64 * 1024 * 1024;
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

// 交错图还原整帧和最后的编码无法中途取消，同一时刻只允许一个任务分配这些缓冲。
static DECODER: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

/// 在异步线程等待上一次缩图结束，排队期间已经切走的图片不再投递到阻塞线程。
pub(crate) async fn load(
    supervisor: &crate::core::supervisor::AppSupervisor,
    store: super::ImageStore,
    file_name: String,
    max_edge: u32,
) -> Result<Vec<u8>> {
    let flag = ReadFlag::current();
    let permit = DECODER.lock().await;
    flag.check()?;
    supervisor
        .run_blocking("clipboard-preview-image", move || {
            let _permit = permit;
            flag.check()?;
            let path = store.origin_path(&file_name)?;
            display_png(&path, max_edge, &flag)
        })
        .await
        .map_err(|err| image_error(format!("preview image task join failed: {err}")))?
        .ok_or_else(|| image_error("application is shutting down"))?
}

/// 分辨率按总像素计算，文件大小按十进制 MB 计算，刚好等于阈值时保留原尺寸。
pub(crate) fn needs_thumbnail(width: u32, height: u32, file_bytes: u64) -> bool {
    u64::from(width) * u64::from(height) > 1920 * 1080 || file_bytes > 10_000_000
}

/// 先验证文件和 IHDR 再分配行缓冲。返回空字节表示应沿用原图。
fn display_png(path: &Path, max_edge: u32, flag: &ReadFlag) -> Result<Vec<u8>> {
    flag.check()?;
    let max_edge = max_edge.clamp(300, 1920);
    let file = File::open(path).map_err(image_error)?;
    let metadata = file.metadata().map_err(image_error)?;
    if !metadata.is_file() || metadata.len() > super::MAX_IMAGE_ALLOC as u64 {
        return Err(image_error("invalid preview image size"));
    }

    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_limits(png::Limits {
        bytes: 8 * 1024 * 1024,
    });
    let header = decoder.read_header_info().map_err(image_error)?;
    let (width, height) = (header.width, header.height);
    let edge = width.max(height);
    if width == 0
        || height == 0
        || edge > MAX_EDGE
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err(image_error("invalid preview dimensions"));
    }
    // 空响应沿用原图路径，普通图片无需解码、转码或通过 IPC 传递整张图。
    if edge <= max_edge || !needs_thumbnail(width, height, metadata.len()) {
        return Ok(Vec::new());
    }
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(image_error)?;
    if reader.info().animation_control.is_some() || reader.info().frame_control.is_some() {
        // 静态缩图会丢失动画，保持 WebView 原有的 APNG 播放能力。
        return Ok(Vec::new());
    }
    flag.check()?;
    let (color, _) = reader.output_color_type();
    // Adam7 的行按多次扫描交错抵达，必须先还原成连续像素。
    let frame = if reader.info().interlaced {
        let size = reader
            .output_buffer_size()
            .filter(|&size| size <= MAX_FRAME_BYTES)
            .ok_or_else(|| image_error("preview frame too large"))?;
        let mut pixels = vec![0; size];
        reader.next_frame(&mut pixels).map_err(image_error)?;
        Some(pixels)
    } else {
        None
    };
    flag.check()?;
    let mut bytes = Vec::new();
    let scale = |value: u32| ((value * max_edge + edge / 2) / edge).max(1);
    let (out_w, out_h) = (scale(width), scale(height));
    let channels = color.samples();
    let stride = width as usize * channels;
    let mut output = Vec::with_capacity((out_w * out_h * 4) as usize);
    let mut sums = vec![[0_u64; 4]; out_w as usize];
    let mut line = vec![[0_u64; 4]; out_w as usize];
    for y in 0..height {
        flag.check()?;
        let row;
        let pixels = if let Some(frame) = &frame {
            &frame[y as usize * stride..(y as usize + 1) * stride]
        } else {
            row = reader
                .next_row()
                .map_err(image_error)?
                .ok_or_else(|| image_error("missing preview row"))?;
            row.data()
        };
        sample_line(pixels, channels, width, &mut line);
        let next = (y + 1) * out_h;
        let overflow = next % height;
        if next / height == y * out_h / height {
            accumulate(&mut sums, &line, out_h);
        } else {
            accumulate(&mut sums, &line, out_h - overflow);
            append_line(&mut output, &sums, u64::from(width) * u64::from(height));
            sums.fill([0; 4]);
            if overflow > 0 {
                accumulate(&mut sums, &line, overflow);
            }
        }
    }
    if frame.is_none() && reader.next_row().map_err(image_error)?.is_some() {
        return Err(image_error("unexpected preview row"));
    }
    reader.finish().map_err(image_error)?;
    flag.check()?;
    encode(
        &mut bytes,
        out_w,
        out_h,
        png::ColorType::Rgba,
        png::BitDepth::Eight,
        &output,
    )?;
    flag.check()?;
    Ok(bytes)
}

/// 在整数坐标系中按像素覆盖面积加权。颜色先乘透明度，避免全透明像素污染细线边缘。
fn sample_line(pixels: &[u8], channels: usize, width: u32, line: &mut [[u64; 4]]) {
    let out_w = line.len() as u32;
    for (index, sum) in line.iter_mut().enumerate() {
        let left = index as u32 * width;
        let right = left + width;
        *sum = [0; 4];
        for x in left / out_w..right.div_ceil(out_w) {
            let start = x as usize * channels;
            let pixel = &pixels[start..start + channels];
            let weight = u64::from(right.min((x + 1) * out_w) - left.max(x * out_w));
            let alpha = if channels == 2 || channels == 4 {
                pixel[channels - 1]
            } else {
                255
            };
            let opacity = u64::from(alpha) * weight;
            for c in 0..3 {
                sum[c] += u64::from(pixel[if channels < 3 { 0 } else { c }]) * opacity;
            }
            sum[3] += opacity;
        }
    }
}

/// 一行源像素最多跨越两行目标像素，分别累计各自的覆盖高度。
fn accumulate(sums: &mut [[u64; 4]], line: &[[u64; 4]], weight: u32) {
    for (sum, pixel) in sums.iter_mut().zip(line) {
        for c in 0..4 {
            sum[c] += pixel[c] * u64::from(weight);
        }
    }
}

/// 恢复非预乘的 RGBA，单个输出像素的总权重为原图宽乘高。
fn append_line(output: &mut Vec<u8>, sums: &[[u64; 4]], area: u64) {
    for &[r, g, b, alpha] in sums {
        for value in [r, g, b] {
            output.push(((value + alpha / 2) / alpha.max(1)) as u8);
        }
        output.push(((alpha + area / 2) / area) as u8);
    }
}

/// 新建 PNG 头，只写像素及颜色布局，不透传原图的附属数据块。
fn encode(
    bytes: &mut Vec<u8>,
    width: u32,
    height: u32,
    color: png::ColorType,
    depth: png::BitDepth,
    pixels: &[u8],
) -> Result<()> {
    let mut encoder = png::Encoder::new(bytes, width, height);
    encoder.set_color(color);
    encoder.set_depth(depth);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().map_err(image_error)?;
    writer.write_image_data(pixels).map_err(image_error)?;
    writer.finish().map_err(image_error)
}

fn image_error(error: impl std::fmt::Display) -> AppError {
    AppError::Clipboard(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::read_request::ReadRequests;
    use std::fs;

    #[test]
    fn thresholds_are_strict_and_independent_of_orientation() {
        for (w, h) in [(1920, 1080), (1080, 1920), (1440, 1440), (3840, 540)] {
            assert!(!needs_thumbnail(w, h, 10_000_000));
            assert!(needs_thumbnail(w, h, 10_000_001));
            assert!(needs_thumbnail(w, h + 1, 1));
        }
        assert!(needs_thumbnail(u32::MAX, u32::MAX, 0));
    }

    #[test]
    fn requests_the_original_without_decoding_below_threshold() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("image.png");
        let mut bytes = Vec::new();
        let pixels = [234, 23, 0, 87].repeat(1200);
        {
            let mut encoder = png::Encoder::new(&mut bytes, 1200, 1);
            encoder.set_color(png::ColorType::Rgba);
            encoder
                .add_text_chunk("Comment".into(), "private".into())
                .unwrap();
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&pixels).unwrap();
            writer.finish().unwrap();
        }
        fs::write(&path, &bytes).unwrap();
        let result = display_png(&path, 512, &ReadFlag::default()).unwrap();
        assert!(result.is_empty());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn file_size_alone_triggers_scaling_for_a_sixteen_bit_png() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.png");
        let mut encoder = png::Encoder::new(File::create(&path).unwrap(), 1280, 1024);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Sixteen);
        encoder.set_compression(png::Compression::NoCompression);
        let mut writer = encoder.write_header().unwrap();
        writer
            .write_image_data(&vec![255; 1280 * 1024 * 8])
            .unwrap();
        writer.finish().unwrap();
        assert!(fs::metadata(&path).unwrap().len() > 10_000_000);

        let result = display_png(&path, 640, &ReadFlag::default()).unwrap();
        let image = image::load_from_memory(&result).unwrap().into_rgba8();
        assert_eq!(image.dimensions(), (640, 512));
        assert_eq!(image.get_pixel(0, 0).0, [255; 4]);
    }

    #[test]
    fn downsampling_keeps_fine_lines_and_ignores_transparent_rgb() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("portrait.png");
        let mut bytes = Vec::new();
        let mut row = [0, 0, 255, 0].repeat(1080);
        row[..4].copy_from_slice(&[255, 0, 0, 255]);
        encode(
            &mut bytes,
            1080,
            1924,
            png::ColorType::Rgba,
            png::BitDepth::Eight,
            &row.repeat(1924),
        )
        .unwrap();
        fs::write(&path, &bytes).unwrap();
        let result = display_png(&path, 962, &ReadFlag::default()).unwrap();
        let image = image::load_from_memory(&result).unwrap().into_rgba8();
        assert_eq!(image.dimensions(), (540, 962));
        assert_eq!(image.get_pixel(0, 0).0, [255, 0, 0, 128]);
        assert_eq!(image.get_pixel(0, 961).0, [255, 0, 0, 128]);
        assert_eq!(image.get_pixel(1, 0).0, [0, 0, 0, 0]);
        fs::write(&path, &bytes[..bytes.len() - 12]).unwrap();
        assert!(display_png(&path, 512, &ReadFlag::default()).is_err());
    }

    #[test]
    fn fractional_resize_preserves_gray_and_does_not_enlarge() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("image.png");
        let mut bytes = Vec::new();
        encode(
            &mut bytes,
            1601,
            1301,
            png::ColorType::Grayscale,
            png::BitDepth::Eight,
            &vec![97; 1601 * 1301],
        )
        .unwrap();
        fs::write(&path, bytes).unwrap();
        assert!(display_png(&path, 1920, &ReadFlag::default())
            .unwrap()
            .is_empty());
        let result = display_png(&path, 513, &ReadFlag::default()).unwrap();
        let image = image::load_from_memory(&result).unwrap().into_rgba8();
        assert_eq!(image.dimensions(), (513, 417));
        assert!(image.pixels().all(|p| p.0 == [97, 97, 97, 255]));
    }

    #[test]
    fn animated_png_keeps_the_original_and_both_frames() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("animated.png");
        let mut encoder = png::Encoder::new(File::create(&path).unwrap(), 1920, 1081);
        encoder.set_color(png::ColorType::Grayscale);
        encoder.set_animated(2, 0).unwrap();
        let mut writer = encoder.write_header().unwrap();
        for value in [0, 255] {
            writer.write_image_data(&vec![value; 1920 * 1081]).unwrap();
        }
        writer.finish().unwrap();
        let original = fs::read(&path).unwrap();
        assert!(display_png(&path, 600, &ReadFlag::default())
            .unwrap()
            .is_empty());
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[test]
    fn long_screenshots_stay_within_pixel_and_row_limits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("scroll.png");
        let mut bytes = Vec::new();
        encode(
            &mut bytes,
            64,
            40_000,
            png::ColorType::Grayscale,
            png::BitDepth::Eight,
            &vec![81; 64 * 40_000],
        )
        .unwrap();
        fs::write(&path, bytes).unwrap();
        let result = display_png(&path, 1000, &ReadFlag::default()).unwrap();
        let image = image::load_from_memory(&result).unwrap().into_rgba8();
        assert_eq!(image.dimensions(), (2, 1000));
        assert!(image.pixels().all(|p| p.0 == [81, 81, 81, 255]));
    }

    #[tokio::test]
    async fn queued_cancelled_image_never_reaches_the_file_store() {
        let reads = ReadRequests::default();
        let dir = tempfile::tempdir().unwrap();
        let store = crate::clipboard::ImageStore::for_test(dir.path().to_owned());
        let supervisor = crate::core::supervisor::AppSupervisor::new();
        let permit = DECODER.lock().await;
        let id = uuid::Uuid::new_v4();
        let request = reads.run(Some(id.to_string()), async {
            let error = load(&supervisor, store, "invalid.png".into(), 600)
                .await
                .unwrap_err();
            assert_eq!(error.to_string(), "read cancelled");
            Ok(())
        });
        let cancel = async {
            tokio::task::yield_now().await;
            reads.cancel(id);
            drop(permit);
        };
        let (result, ()) = tokio::join!(request, cancel);
        assert_eq!(result.unwrap_err().to_string(), "read cancelled");
    }

    #[test]
    fn rejects_invalid_files_and_oversized_headers_before_decoding() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("invalid.png");
        fs::write(&path, b"BMnot a PNG").unwrap();
        assert!(display_png(&path, 512, &ReadFlag::default()).is_err());
        for (w, h) in [(MAX_EDGE + 1, 1), (8192, 8193)] {
            let mut bytes = Vec::new();
            drop(png::Encoder::new(&mut bytes, w, h).write_header().unwrap());
            fs::write(&path, bytes).unwrap();
            let err = display_png(&path, 512, &ReadFlag::default()).unwrap_err();
            assert_eq!(err.to_string(), "invalid preview dimensions");
        }
    }

    #[tokio::test]
    async fn cancelled_read_stops_before_opening_the_file() {
        let reads = ReadRequests::default();
        let result = reads
            .run(None, async {
                reads.cancel_all();
                let error =
                    display_png(Path::new("missing.png"), 512, &ReadFlag::current()).unwrap_err();
                assert_eq!(error.to_string(), "read cancelled");
                Ok(())
            })
            .await;
        assert!(result.is_err());
    }
}
