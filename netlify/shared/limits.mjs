// Small helpers that keep a warm function instance from growing forever
// and stop one visitor from burning the API budget.

export class LruMap {
  constructor(max = 500) { this.max = max; this.map = new Map(); }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);          // touch: most recent last
    return value;
  }
  has(key) { return this.map.has(key); }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return this;
  }
  get size() { return this.map.size; }
}

// Token bucket per visitor: a burst is fine, sustained hammering isn't.
export function rateLimiter({ burst = 8, perMinute = 6, max = 2000 } = {}) {
  const buckets = new LruMap(max);
  return function take(key, now = Date.now()) {
    const b = buckets.get(key) || { tokens: burst, at: now };
    const refill = ((now - b.at) / 60_000) * perMinute;
    b.tokens = Math.min(burst, b.tokens + refill);
    b.at = now;
    if (b.tokens < 1) {
      buckets.set(key, b);
      return { ok: false, retryAfter: Math.ceil(((1 - b.tokens) / perMinute) * 60) };
    }
    b.tokens -= 1;
    buckets.set(key, b);
    return { ok: true };
  };
}

export const clientKey = (req) =>
  req.headers.get("x-nf-client-connection-ip") ||
  (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
  "unknown";

// Telegram's Markdown breaks on stray _ * [ ` in coin names and symbols.
export const escapeMarkdown = (text) => String(text ?? "").replace(/([_*[\]`])/g, "\\$1");
