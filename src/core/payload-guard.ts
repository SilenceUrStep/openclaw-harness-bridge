/**
 * core/payload-guard.ts — payload JSON 截断守卫（v0.5-comm 从 ledger.ts 抽出共享）。
 *
 * 使用方：ledger task_event（RFC 5.1 的 2KB 纪律）与 mailbox message 信封 payload
 * （v0.5-comm 同一纪律）。先字段级收缩保 JSON 可解析，超限再硬截断兜底。
 */

/** payload JSON 与其中长字符串的单条截断上限（RFC 5.1：2KB） */
export const MAX_PAYLOAD_BYTES = 2048;

export function truncate2kb(text: string, max = MAX_PAYLOAD_BYTES): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

/** 整行 payload ≤ 2KB：先字段级截断保 JSON 可解析，超限再硬截断兜底 */
export function truncatePayload(payload: unknown): string {
  const safe = (v: unknown): string => {
    try {
      return JSON.stringify(v) ?? "null";
    } catch {
      return JSON.stringify({ unserializable: true });
    }
  };
  let json = safe(payload);
  if (json.length <= MAX_PAYLOAD_BYTES) return json;
  for (const cap of [2016, 128, 24]) {
    json = safe(shrinkStrings(payload, cap, 0));
    if (json.length <= MAX_PAYLOAD_BYTES) return json;
  }
  return `${json.slice(0, MAX_PAYLOAD_BYTES)}…[truncated]`;
}

function shrinkStrings(v: unknown, cap: number, depth: number): unknown {
  if (depth > 4) return v;
  if (typeof v === "string") return v.length > cap ? truncate2kb(v, cap) : v;
  if (Array.isArray(v)) return v.map((x) => shrinkStrings(x, cap, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = shrinkStrings(val, cap, depth + 1);
    }
    return out;
  }
  return v;
}
