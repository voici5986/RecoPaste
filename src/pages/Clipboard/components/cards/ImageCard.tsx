import { useMount, useUnmount } from "ahooks";
import type { CSSProperties, FC } from "react";
import { useRef, useState } from "react";
import { useSnapshot } from "valtio";
import { getClipboardImagePath } from "@/commands";
import AssetImage from "@/components/AssetImage";
import { settingsState } from "@/stores/settings";
import type { ClipboardItem } from "@/types/clipboard";

interface ImageLayout {
  aspectRatio: number;
  width: number;
}

type ImageLoadStage =
  | "thumbnail"
  | "refreshingThumbnail"
  | "refreshedThumbnail"
  | "original"
  | "failed";

/** 根据图片原始尺寸和高度上限计算预留布局，并将宽度交给容器进一步约束。 */
export const calculateImageLayout = (
  width: number | null,
  height: number | null,
  maxHeight: number,
): ImageLayout | null => {
  if (
    width === null ||
    height === null ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(maxHeight) ||
    width <= 0 ||
    height <= 0 ||
    maxHeight <= 0
  ) {
    return null;
  }

  const aspectRatio = width / height;

  return {
    aspectRatio,
    width: Math.min(width, maxHeight * aspectRatio),
  };
};

/**
 * 剪贴板图片按需从 Rust 取得缩略图；文件卡片的单图预览仍直接使用实际文件路径。
 */
const ImageCard: FC<ClipboardItem> = (props) => {
  const { content, height, imageThumbnailPath, kind, width } = props;
  const { clipboard } = useSnapshot(settingsState);
  const [loadedImagePath, setLoadedImagePath] = useState<string | null>(
    kind === "image" ? (imageThumbnailPath ?? null) : null,
  );
  const isMountedRef = useRef(false);
  const generationRef = useRef(0);
  const thumbnailRef = useRef<AbortController | null>(null);
  const loadStageRef = useRef<ImageLoadStage>("thumbnail");
  const [imageSourceKey, setImageSourceKey] = useState(0);
  const imageMaxHeight = clipboard.display.imageMaxHeight;
  const imageLayout =
    kind === "image"
      ? calculateImageLayout(width, height, imageMaxHeight)
      : null;
  const layoutStyle: CSSProperties | undefined = imageLayout
    ? {
        aspectRatio: imageLayout.aspectRatio,
        maxHeight: imageMaxHeight,
        maxWidth: "100%",
        width: imageLayout.width,
      }
    : void 0;

  const loadOriginalImage = async (generation: number, signal: AbortSignal) => {
    loadStageRef.current = "original";
    const path = await getClipboardImagePath(content, false, signal);
    if (!isMountedRef.current || generationRef.current !== generation) {
      return;
    }

    if (!path) {
      loadStageRef.current = "failed";
      return;
    }

    setLoadedImagePath(path);
    setImageSourceKey((current) => current + 1);
  };

  useMount(() => {
    if (kind !== "image") return;

    isMountedRef.current = true;
    generationRef.current += 1;
    const generation = generationRef.current;
    if (imageThumbnailPath) return;
    const controller = new AbortController();
    thumbnailRef.current = controller;

    const loadImage = async () => {
      const path = await getClipboardImagePath(
        content,
        true,
        controller.signal,
      );
      if (!isMountedRef.current || generationRef.current !== generation) {
        return;
      }

      if (path) {
        setLoadedImagePath(path);
        return;
      }

      await loadOriginalImage(generation, controller.signal);
    };

    void loadImage();
  });

  useUnmount(() => {
    thumbnailRef.current?.abort();
    isMountedRef.current = false;
    generationRef.current += 1;
  });

  const handleImageError = async () => {
    if (kind !== "image" || !isMountedRef.current) return;

    const generation = generationRef.current;
    if (loadStageRef.current === "thumbnail") {
      loadStageRef.current = "refreshingThumbnail";
      thumbnailRef.current?.abort();
      const controller = new AbortController();
      thumbnailRef.current = controller;
      const path = await getClipboardImagePath(
        content,
        true,
        controller.signal,
      );
      if (!isMountedRef.current || generationRef.current !== generation) {
        return;
      }

      if (!path) {
        await loadOriginalImage(generation, controller.signal);
        return;
      }

      loadStageRef.current = "refreshedThumbnail";
      setLoadedImagePath(path);
      setImageSourceKey((current) => current + 1);
      return;
    }

    if (loadStageRef.current === "refreshedThumbnail") {
      thumbnailRef.current?.abort();
      const controller = new AbortController();
      thumbnailRef.current = controller;
      await loadOriginalImage(generation, controller.signal);
      return;
    }

    if (loadStageRef.current === "original") {
      loadStageRef.current = "failed";
    }
  };

  const src = kind === "image" ? loadedImagePath : imageThumbnailPath;
  if (layoutStyle) {
    return (
      <div className="self-start" style={layoutStyle}>
        <AssetImage
          className="block h-full w-full"
          key={imageSourceKey}
          onError={handleImageError}
          src={src}
          style={{
            height: "100%",
            maxHeight: imageMaxHeight,
            objectFit: "contain",
            width: "100%",
          }}
        />
      </div>
    );
  }

  return (
    <AssetImage
      className="self-start"
      key={imageSourceKey}
      onError={handleImageError}
      src={src}
      style={{ maxHeight: imageMaxHeight }}
    />
  );
};

export default ImageCard;
