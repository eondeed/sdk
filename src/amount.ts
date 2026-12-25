import { MAX_UINT64 } from "./cbor.ts";
import { invalid } from "./errors.ts";
import type { Amount } from "./types.ts";

/** 1 RWC 等于一百万个最小单位。链上和接口里的金额都是最小单位。 */
export const UNITS_PER_RWC = 1_000_000n;

/**
 * 解析金额，规则和钱包相同：纯数字是最小单位，带 rwc 的是 RWC，最多 6 位小数。
 * "1500000" 和 "1.5rwc" 是同一个数。全程用整数计算。
 */
export function parseAmount(text: string): bigint {
  const s = text.trim().toLowerCase();
  const [, whole = "", frac = ""] = /^(\d*)(?:\.(\d{0,6}))?\s*rwc$/.exec(s) ?? [];
  const units = /^\d+$/.test(s) ? BigInt(s) : whole || frac ? BigInt(whole || "0") * UNITS_PER_RWC + BigInt(frac.padEnd(6, "0")) : -1n;
  if (units < 0n) throw invalid(`"${text}" is not a valid amount; write 1500000 or 1.5rwc`);
  if (units > MAX_UINT64) throw invalid(`amount "${text}" is too large`);
  return units;
}

/** 把最小单位换算成 RWC：整数部分加千分位，小数去掉末尾的零，不带单位。 */
export function formatAmount(units: Amount | bigint | number): string {
  const u = BigInt(units);
  const whole = (u / UNITS_PER_RWC).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (u % UNITS_PER_RWC).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}
