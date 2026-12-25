export type Json = null | boolean | number | bigint | string | Json[] | JsonObject;
export interface JsonObject {
  [key: string]: Json;
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;
const STRING = /"[^"\\\u0000-\u001f]*(?:\\.[^"\\\u0000-\u001f]*)*"/y;

/**
 * 解析 JSON，整数不丢精度：超过 2^53 的给出 bigint，其余给出 number。
 * JSON.parse 会把大整数变成近似值，金额和仓单资料都不能那样读。
 *
 * strict 用于仓单资料：小数、科学计数法和重复的键都报错。重复的键在不同的程序里
 * 读出来的值可能不同，这样的资料没有唯一的含义。
 */
export function parseJson(text: string, { strict = false, maxDepth = 100 } = {}): Json {
  let i = 0;
  const fail = (what: string): never => {
    throw new SyntaxError(`${what} at position ${i}`);
  };
  const space = () => {
    while (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t") i++;
  };
  const match = (re: RegExp) => {
    re.lastIndex = i;
    const m = re.exec(text);
    if (m) i = re.lastIndex;
    return m;
  };
  const string = (): string => {
    const m = match(STRING) ?? fail("invalid JSON string");
    // 落单的代理项没有对应的 UTF-8，统一换成 U+FFFD，与 Go 的做法相同。
    return (JSON.parse(m[0]) as string).toWellFormed();
  };
  /** 读一串用逗号隔开的内容，直到 close。 */
  const list = (close: string, item: () => void) => {
    i++;
    space();
    if (text[i] === close) return void i++;
    for (;;) {
      item();
      space();
      if (text[i] === close) return void i++;
      if (text[i] !== ",") fail(`expected "," or "${close}"`);
      i++;
      space();
    }
  };

  const value = (path: string, depth: number): Json => {
    if (depth > maxDepth) fail(`nested deeper than ${maxDepth} levels`);
    space();
    switch (text[i]) {
      case "{": {
        const entries: [string, Json][] = [];
        const seen = new Set<string>();
        list("}", () => {
          const key = string();
          const at = path ? `${path}.${key}` : key;
          if (strict && seen.has(key)) fail(`duplicate key "${at}"`);
          seen.add(key);
          space();
          if (text[i] !== ":") fail('expected ":"');
          i++;
          entries.push([key, value(at, depth + 1)]);
        });
        // fromEntries 把 "__proto__" 也当成普通的键。
        return Object.fromEntries(entries);
      }
      case "[": {
        const items: Json[] = [];
        list("]", () => items.push(value(`${path}[${items.length}]`, depth + 1)));
        return items;
      }
      case '"':
        return string();
    }
    for (const [word, v] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    const m = match(NUMBER) ?? fail("invalid JSON");
    if (m[1] || m[2]) return strict ? fail(`${path || "value"}: ${m[0]} is not an integer, use the smallest unit or a string`) : Number(m[0]);
    const n = BigInt(m[0]);
    return n >= Number.MIN_SAFE_INTEGER && n <= Number.MAX_SAFE_INTEGER ? Number(n) : n;
  };

  const out = value("", 0);
  space();
  if (i < text.length) fail("unexpected content after the JSON value");
  return out;
}
