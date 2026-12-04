/**
 * 时钟抽象：生产环境使用真实时间；本地工牌回放使用统一演练时钟，
 * 场景文件里的整数分钟通过 at(minute, second) 映射到固定基准时刻。
 */
export class Clock {
  constructor(baseMs = Date.now()) {
    this.baseMs = baseMs;
    this.nowMs = baseMs;
  }

  now() {
    return this.nowMs;
  }

  set(ms) {
    this.nowMs = ms;
    return ms;
  }

  /** 演练分钟 → epoch ms；second 用于同一分钟内的因果排序。 */
  at(minute, second = 0) {
    return this.baseMs + Math.round(minute * 60_000) + second * 1000;
  }

  toIso(ms = this.nowMs) {
    return new Date(ms).toISOString();
  }
}

export function parseTime(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number") return value;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`无效时间：${value}`);
  return ms;
}

export function minuteWindowToMs(baseMs, window) {
  // 场景中的窗口是相对演练基准的 [起分钟, 止分钟]
  return [baseMs + window[0] * 60_000, baseMs + window[1] * 60_000];
}
