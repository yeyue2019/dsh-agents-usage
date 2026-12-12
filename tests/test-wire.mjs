// tests/test-wire.mjs —— wireJson lossless 净化回归（typert 出边界兜底）。
import { wireJson } from "../lib/wire-json.js";
import { makeAssert } from "./helpers.mjs";

const assert = makeAssert();

assert.deepEqual(wireJson({ a: 1, b: undefined, c: "x" }), { a: 1, c: "x" }, "undefined 属性剔除");
assert.equal(wireJson(Number.NaN), undefined, "NaN 剔除");
assert.equal(wireJson(Number.POSITIVE_INFINITY), undefined, "Infinity 剔除");
assert.equal(wireJson(-0), 0, "-0 归 0");
assert.equal(wireJson("文本"), "文本", "字符串原样");
assert.deepEqual(wireJson({ n: -0, ok: true }), { n: 0, ok: true }, "嵌套 -0 归 0");

const sym = Symbol("quotaSource");
assert.deepEqual(wireJson({ [sym]: 1, keep: 2 }), { keep: 2 }, "符号键剔除");
assert.equal(wireJson(new Date("2026-01-01T00:00:00Z")), undefined, "非普通对象剔除");
assert.deepEqual(wireJson([1, undefined, 3]), [1, undefined, 3].map(v => wireJson(v)), "数组洞式 undefined 归化为剔除");

const cyclic = { name: "root" };
cyclic.self = cyclic;
assert.deepEqual(wireJson(cyclic), { name: "root" }, "循环引用断开");
assert.equal(wireJson(null), null, "null 原样");

assert.summary();
