import type { ClipboardPreviewPayload } from "@/commands";
import { PREVIEW_TEXT_STATE } from "@/constants/preview";
import {
  PREVIEW_CACHE_ITEM_TEXT_BYTES,
  PREVIEW_CACHE_LIMIT,
  PREVIEW_CACHE_TEXT_BYTES,
} from "./constants";

const encoder = new TextEncoder();
const textSizes = new WeakMap<ClipboardPreviewPayload, number>();

/**
 * 正文按 UTF-8 计费。明显超限时跳过编码，避免为大文本分配等量临时内存。
 */
function textBytes(payload: ClipboardPreviewPayload) {
  const text = payload.text;
  if (!text) return 0;
  if (text.length > PREVIEW_CACHE_ITEM_TEXT_BYTES) return text.length;

  const cached = textSizes.get(payload);
  if (cached !== void 0) return cached;

  const bytes = encoder.encode(text).byteLength;
  textSizes.set(payload, bytes);
  return bytes;
}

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
 * 同一条目只保留最新版本，超出正文预算或条数时按最近访问顺序淘汰。
 */
export function writeCachedPayload(
  cache: Map<string, ClipboardPreviewPayload>,
  nextPayload: ClipboardPreviewPayload,
  redactSecrets: boolean,
) {
  let bytes = 0;
  for (const [key, cached] of cache) {
    if (cached.id === nextPayload.id) cache.delete(key);
    else bytes += textBytes(cached);
  }

  if (
    nextPayload.isSensitive ||
    nextPayload.textState === PREVIEW_TEXT_STATE.REDACTED
  )
    return;

  const size = textBytes(nextPayload);
  if (size > PREVIEW_CACHE_ITEM_TEXT_BYTES) return;

  while (
    cache.size >= PREVIEW_CACHE_LIMIT ||
    bytes + size > PREVIEW_CACHE_TEXT_BYTES
  ) {
    const oldest = cache.entries().next().value;
    if (!oldest) break;

    bytes -= textBytes(oldest[1]);
    cache.delete(oldest[0]);
  }

  cache.set(cacheKey(nextPayload, redactSecrets), nextPayload);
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
