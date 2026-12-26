//! 先在显示器坐标中选边，再裁出同列卡片共用的原生窗口。纵向移动锚点不调整 WebView 尺寸。
use super::*;

/// 连线控制点最多向端点外延伸 64 个逻辑像素，另留端点和阴影空间。
const BLEED: f64 = 72.0;

/// 同侧所有卡片的最大面板由两个极端锚点包围。动态高度只会向该范围内部收缩。
pub(super) fn localize(
    layout: &mut PreviewLayout,
    area: &PhysicalRect<i32, u32>,
    scale: f64,
    main: Option<&PreviewClipboardWindowRect>,
) -> PhysicalRect<i32, u32> {
    let screen = layout.overlay_rect;
    let Some(main) = main.filter(|m| m.width > 0 && m.height > 0) else {
        return *area;
    };
    let Some(visible) = intersect_rect(
        PreviewRect {
            left: (f64::from(main.x) - f64::from(area.position.x)) / scale,
            top: (f64::from(main.y) - f64::from(area.position.y)) / scale,
            width: f64::from(main.width) / scale,
            height: f64::from(main.height) / scale,
        },
        screen,
    ) else {
        return *area;
    };
    let source = layout.source_rect;
    // DOM 锚点在分数缩放下可能跨过客户区边缘不到一个逻辑像素。
    if source.left < visible.left - 1.0
        || source.top < visible.top - 1.0
        || source.right() > visible.right() + 1.0
        || source.bottom() > visible.bottom() + 1.0
    {
        return *area;
    }
    let panel = layout.panel_rect;
    let bounds = inset_rect(screen, PREVIEW_PANEL_MARGIN);
    let extreme = |left, top| {
        clamp_rect(
            raw_panel_rect(
                PreviewRect {
                    left,
                    top,
                    width: 0.0,
                    height: 0.0,
                },
                layout.placement,
                (panel.width, panel.height),
            ),
            bounds,
        )
    };
    let first = extreme(visible.left, visible.top);
    let last = extreme(visible.right(), visible.bottom());
    // 左右分离时，背向面板的卡片边在前端连线评分中恒劣于对边。上下边的
    // 端点位于卡片中线，只沿 y 轴外伸。面板侧仍保留完整的控制点和阴影空间。
    let (left, right) = match layout.placement {
        PreviewPlacement::Right if panel.left >= source.right() => (
            (source.center_x() - 8.0).min(panel.left - BLEED),
            panel.right() + BLEED,
        ),
        PreviewPlacement::Left if panel.right() <= source.left => (
            panel.left - BLEED,
            (source.center_x() + 8.0).max(panel.right() + BLEED),
        ),
        _ => (
            visible.left.min(first.left) - BLEED,
            visible.right().max(last.right()) + BLEED,
        ),
    };
    let x = (left * scale).floor().max(0.0) as u32;
    let y = ((visible.top.min(first.top) - BLEED) * scale)
        .floor()
        .max(0.0) as u32;
    let right = ((right * scale).ceil() as u32).min(area.size.width);
    let bottom = (((visible.bottom().max(last.bottom()) + BLEED) * scale).ceil() as u32)
        .min(area.size.height);
    if right <= x || bottom <= y {
        return *area;
    }
    // overlay_rect 仍表示完整屏幕在局部视口中的边界，供前端测高和鼠标命中使用。
    for rect in [
        &mut layout.overlay_rect,
        &mut layout.source_rect,
        &mut layout.panel_rect,
    ] {
        rect.left -= f64::from(x) / scale;
        rect.top -= f64::from(y) / scale;
    }
    layout.viewport_size = PhysicalSize::new(right - x, bottom - y);
    PhysicalRect {
        position: PhysicalPosition::new(area.position.x + x as i32, area.position.y + y as i32),
        size: layout.viewport_size,
    }
}
