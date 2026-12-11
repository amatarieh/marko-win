import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOverrides, readOverrideFile } from "../shared/watch.mjs";

test("a live override changes the shown state and expires by itself", async () => {
  const dir = await mkdtemp(join(tmpdir(), "marko-overrides-"));
  const file = join(dir, "overrides.json");
  const now = Date.now();
  try {
    await writeFile(file, JSON.stringify({
      github: { state: "down", until: now + 20_000 },
      markowin: { state: "unknown", until: now - 1 },
    }));

    const live = await readOverrideFile(file, now);
    assert.deepEqual(Object.keys(live), ["github"]);
    assert.equal(live.github.state, "down");

    const services = [
      { key: "github", name: "github api", state: "up", code: 200, detail: "GitHub answered" },
      { key: "markowin", name: "marko.win", state: "up", code: 200, detail: "HTTP 200" },
    ];
    const shown = applyOverrides(services, live, now);
    assert.equal(shown[0].state, "down");
    assert.equal(shown[0].realState, "up");
    assert.equal(shown[0].forced, true);
    assert.equal(shown[0].forcedRemaining, 20);
    assert.equal(shown[1].state, "up");
    assert.equal(shown[1].forced, undefined);

    const expired = applyOverrides(services, live, now + 21_000);
    assert.equal(expired[0].state, "up");
    assert.equal(expired[0].forced, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing or broken override file changes nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "marko-overrides-"));
  const file = join(dir, "overrides.json");
  try {
    assert.deepEqual(await readOverrideFile(file), {});
    await writeFile(file, "not json");
    assert.deepEqual(await readOverrideFile(file), {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
