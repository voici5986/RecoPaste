import { useMount, useUnmount } from "ahooks";
import { Button, Empty, Spin } from "antd";
import { type FC, type SyntheticEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  type ClipboardPreviewPayload,
  getClipboardPreviewImage,
} from "@/commands";
import AssetImage from "@/components/AssetImage";
import { log } from "@/utils/log";
import { storedImageSize } from "../layout";
import type { PreviewMeasuredSize } from "../measurement";

interface Props {
  payload: ClipboardPreviewPayload;
  maxEdge?: number;
  onImageSize?: (size: PreviewMeasuredSize) => void;
}

/**
 * 每次切图或物理尺寸改变时由父级重建。候选大图在结果返回前不挂载原图，
 * 临时 PNG 只属于当前画面，不随预览正文进入缓存。
 */
const PreviewImage: FC<Props> = (props) => {
  const { payload, maxEdge, onImageSize } = props;
  const { imageExists, imagePath, previewImageFile } = payload;
  const { t } = useTranslation("preview");
  const controllerRef = useRef<AbortController | null>(null);
  const urlRef = useRef<string | null>(null);
  const [source, setSource] = useState<
    "pending" | "original" | "fallback" | "failed" | { url: string }
  >(previewImageFile && maxEdge ? "pending" : "original");

  useMount(() => {
    if (!imageExists || !imagePath || !previewImageFile || !maxEdge) return;

    const controller = new AbortController();
    controllerRef.current = controller;

    const loadImage = async () => {
      try {
        const bytes = await getClipboardPreviewImage(
          previewImageFile,
          maxEdge,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (bytes.byteLength > 0) {
          urlRef.current = URL.createObjectURL(
            new Blob([bytes], { type: "image/png" }),
          );
          setSource({ url: urlRef.current });
        } else {
          setSource("original");
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        log.warn("load resized preview failed", error);
        setSource("fallback");
      }
    };
    void loadImage();
  });

  useUnmount(() => {
    controllerRef.current?.abort();
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
  });

  const showOriginal = () => {
    setSource("original");
  };

  if (!imagePath || !imageExists) {
    return (
      <div className="flex min-h-24 items-center justify-center">
        <Empty
          description={t("empty.imageMissing")}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      </div>
    );
  }

  if (source === "fallback" || source === "failed") {
    return (
      <div className="text-ant-secondary flex h-full min-h-0 items-center justify-center gap-2 px-2 text-sm">
        <span className="truncate" title={t("empty.imageUnavailable")}>
          {t("empty.imageUnavailable")}
        </span>
        {source === "fallback" && (
          <Button className="shrink-0" onClick={showOriginal} size="small">
            {t("image.showOriginal")}
          </Button>
        )}
      </div>
    );
  }

  const handleError = () => {
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    setSource(source === "original" ? "failed" : "fallback");
  };

  const size = storedImageSize(payload);
  const handleImageLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
    if (width > 0 && height > 0) onImageSize?.({ height, width });
  };

  const imageProps = {
    alt: t("image.alt"),
    className:
      "pointer-events-none h-auto max-h-full max-w-full object-contain",
    draggable: false,
    height: size?.height,
    onError: handleError,
    onLoad: size || !previewImageFile ? void 0 : handleImageLoad,
    width: size?.width,
  } as const;

  return (
    <div className="flex h-full min-h-0 items-center justify-center p-4">
      {source === "pending" ? (
        <Spin size="small" />
      ) : typeof source === "object" ? (
        <img {...imageProps} alt={imageProps.alt} src={source.url} />
      ) : (
        <AssetImage {...imageProps} src={imagePath} />
      )}
    </div>
  );
};

export default PreviewImage;
