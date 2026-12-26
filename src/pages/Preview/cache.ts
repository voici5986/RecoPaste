import type { ClipboardPreviewPayload } from "@/commands";
import { PREVIEW_TEXT_STATE } from "@/constants/preview";
import { PREVIEW_CACHE_LIMIT } from "./constants";

/**
 * 按条目、版本和脱敏状态读取 LRU 缓存，命中后刷新插入顺序。
 */
export function readCachedPayload(
  cache: Map<string, ClipboardPreviewPayload>,
  itemId: string,
  updatedAt: string | null,
  redactSecrets: boolean,
) {
  if (updatedAt === null) return null;

  const key = cacheKey({ id: itemId, updatedAt }, redactSecrets);
  const cached = cache.get(key) ?? null;
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
  }

  return cached;
}

/**
 * 在渲染阶段无副作用地检查缓存，用于同步推导当前预览是否需要 loading 状态。
 */
export function peekCachedPayload(
  cache: Map<string, ClipboardPreviewPayload>,
  itemId: string,
  updatedAt: string | null,
  redactSecrets: boolean,
) {
  if (updatedAt === null) return null;

  return cache.get(cacheKey({ id: itemId, updatedAt }, redactSecrets)) ?? null;
}

/**
 * 写入最近预览 payload，key 绑定 updatedAt 避免内容复用过期。
 */
export function writeCachedPayload(
  cache: Map<string, ClipboardPreviewPayload>,
  nextPayload: ClipboardPreviewPayload,
  redactSecrets: boolean,
) {
  if (
    nextPayload.isSensitive ||
    nextPayload.textState === PREVIEW_TEXT_STATE.REDACTED
  )
    return;

  cache.set(cacheKey(nextPayload, redactSecrets), nextPayload);

  while (cache.size > PREVIEW_CACHE_LIMIT) {
    const [oldestKey] = cache.keys();
    if (!oldestKey) return;

    cache.delete(oldestKey);
  }
}

/**
 * 生成预览 payload 的缓存 key。
 */
export function cacheKey(
  payload: Pick<ClipboardPreviewPayload, "id" | "updatedAt">,
  redactSecrets: boolean,
) {
  return `${payload.id}:${payload.updatedAt}:${redactSecrets ? "redacted" : "full"}`;
}
