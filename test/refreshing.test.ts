import "./check-test-machine.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Refreshing } from "../src/plugin/refreshing.ts";

test("a value is fetched once, then refreshed in the background once stale, while callers get the last value", async () => {
  let now = 0;
  let version = 0;
  const loads: string[] = [];
  const errors: unknown[] = [];
  let fail = false;
  let release: () => void = () => {};
  const cache = new Refreshing<string>({
    freshMs: 60_000,
    now: () => now,
    onError: (error) => errors.push(error),
    async load(key) {
      loads.push(key);
      const value = `${key}${++version}`;
      if (version > 1) await new Promise<void>((resolve) => (release = resolve));
      if (fail) throw new Error("BB is down");
      return value;
    },
  });
  // Callers share the first fetch.
  assert.deepEqual(await Promise.all([cache.get("p"), cache.get("p")]), ["p1", "p1"]);
  now = 59_999;
  assert.equal(await cache.get("p"), "p1");
  assert.deepEqual(loads, ["p"]);

  // Stale: the caller gets the last value at once, and one refresh runs.
  now = 60_000;
  assert.equal(await cache.get("p"), "p1");
  assert.equal(await cache.get("p"), "p1");
  assert.deepEqual(loads, ["p", "p"]);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await cache.get("p"), "p2");

  // A refresh that fails keeps the last value, and is tried again once that is stale too.
  fail = true;
  now = 120_000;
  assert.equal(await cache.get("p"), "p2");
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.equal(await cache.get("p"), "p2");
  assert.equal(loads.length, 3);
  now = 180_000;
  void cache.get("p");
  assert.equal(loads.length, 4);
  release();
});

test("a first fetch that fails reaches its callers, and the next get tries again", async () => {
  let calls = 0;
  const cache = new Refreshing<number>({
    freshMs: 60_000,
    onError: () => assert.fail("only background refreshes are reported"),
    async load() {
      if (++calls === 1) throw new Error("BB is busy");
      return calls;
    },
  });
  await assert.rejects(cache.get("system"), /BB is busy/);
  assert.equal(await cache.get("system"), 2);
  assert.equal(await cache.get("system"), 2);
});

test("read with a fresh token deduplicates per sweep, updates the cache, keeps the last value when a fetch fails, and rejects stale background refreshes", async () => {
  let now = 0;
  let loads = 0;
  let fail = false;
  let releaseBackground: () => void = () => {};
  const errors: unknown[] = [];
  const cache = new Refreshing<string>({
    freshMs: 60_000,
    now: () => now,
    onError: (error) => errors.push(error),
    async load(key) {
      const attempt = ++loads;
      if (attempt === 2) {
        await new Promise<void>((resolve) => (releaseBackground = resolve));
        return `${key}-stale-bg`;
      }
      if (fail) throw new Error("BB unreachable");
      return `${key}-${attempt}`;
    },
  });

  const first = await cache.read("k");
  assert.deepEqual(first, { value: "k-1", known: true });

  now = 60_000;
  assert.deepEqual(await cache.read("k"), { value: "k-1", known: true });
  assert.equal(loads, 2);

  const sweepOne = Symbol();
  const [freshA, freshB] = await Promise.all([cache.read("k", { fresh: sweepOne }), cache.read("k", { fresh: sweepOne })]);
  assert.deepEqual(freshA, { value: "k-3", known: true });
  assert.deepEqual(freshB, { value: "k-3", known: true });
  assert.equal(loads, 3);

  releaseBackground();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await cache.read("k"), { value: "k-3", known: true });

  fail = true;
  const sweepTwo = Symbol();
  assert.deepEqual(await cache.read("k", { fresh: sweepTwo }), { value: "k-3", known: false });
  assert.equal(errors.length, 1);
  assert.deepEqual(await cache.read("k"), { value: "k-3", known: false });

  const cold = new Refreshing<string>({
    freshMs: 60_000,
    onError: () => {},
    async load() {
      throw new Error("cold fail");
    },
  });
  assert.deepEqual(await cold.read("missing", { fresh: Symbol() }), { value: undefined, known: false });
  assert.deepEqual(await cold.read("missing"), { value: undefined, known: false });
});

test("read with fresh true shares one in-flight read across callers and starts a new read after it settles", async () => {
  let loads = 0;
  let release!: () => void;
  const cache = new Refreshing<string>({
    freshMs: 60_000,
    onError: () => {},
    async load(key) {
      const attempt = ++loads;
      if (attempt === 2) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return `${key}-${attempt}`;
    },
  });

  assert.deepEqual(await cache.read("k"), { value: "k-1", known: true });

  const first = cache.read("k", { fresh: true });
  const second = cache.read("k", { fresh: true });
  const third = cache.read("k", { fresh: Symbol() });
  assert.equal(loads, 2);
  release();
  assert.deepEqual(await Promise.all([first, second, third]), [
    { value: "k-2", known: true },
    { value: "k-2", known: true },
    { value: "k-2", known: true },
  ]);

  assert.deepEqual(await cache.read("k", { fresh: true }), { value: "k-3", known: true });
  assert.equal(loads, 3);
});
