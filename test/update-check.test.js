import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  checkForNewerVersion,
  compareVersions,
  installUpdateCheck,
  isNewerVersion,
  readUpdateState,
  satisfiesRange,
} from "../lib/update-check.js";

const SHA = "a".repeat(40);
const MANIFEST = {
  name: "dsh-vault",
  version: "0.2.0",
  engines: { dsh: ">=0.4.0-rc.2 <0.5.0" },
};

function updateFetch(manifest = MANIFEST) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes("/commits?per_page=1")) {
      return new Response(JSON.stringify([{ sha: SHA }]), { status: 200 });
    }
    if (String(url).includes("/contents/package.json")) {
      return new Response(JSON.stringify({
        content: Buffer.from(JSON.stringify(manifest)).toString("base64"),
        encoding: "base64",
      }), { status: 200 });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  return { calls, fetchImpl };
}

test("semantic versions and DSH prerelease ranges are compared correctly", () => {
  assert.equal(compareVersions("0.2.0", "0.1.9") > 0, true);
  assert.equal(isNewerVersion("0.4.0", "0.4.0-rc.2"), true);
  assert.equal(isNewerVersion("0.4.0-rc.2", "0.4.0-rc.10"), false);
  assert.equal(satisfiesRange("0.4.0-rc.2", ">=0.4.0-rc.2 <0.5.0"), true);
  assert.equal(satisfiesRange("0.3.0", ">=0.4.0-rc.2 <0.5.0"), false);
});

test("GitHub latest commit supplies package version and DSH requirements", async () => {
  const { calls, fetchImpl } = updateFetch();
  const result = await checkForNewerVersion({
    repo: "XiaoWind/dsh-vault",
    packageName: "dsh-vault",
    currentVersion: "0.1.0",
    fetchImpl,
  });
  assert.equal(result.status, "newer");
  assert.equal(result.version, "0.2.0");
  assert.equal(result.sha, SHA);
  assert.equal(result.enginesDsh, ">=0.4.0-rc.2 <0.5.0");
  assert.equal(calls.length, 2);
});

async function flushAsyncWork() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

test("a release needing a newer DSH is reported instead of installed", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-update-"));
  const { fetchImpl } = updateFetch();
  const injected = [];
  const effects = [];
  let updateCalls = 0;
  const agent = {
    session: { header: { origin: "user" } },
    inject(message) { injected.push(message); },
  };
  const manager = {
    async listBundles() {
      return [{ name: "dsh-vault", version: "0.1.0", installed: true, update: "git" }];
    },
    async updateBundle() { updateCalls += 1; },
  };
  const ctx = {
    get(service) {
      if (service === "agents") return { list: () => [agent] };
      if (service === "pluginManager") return manager;
      return undefined;
    },
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
    on() { return () => {}; },
  };
  const handle = installUpdateCheck(ctx, {
    plugin: "vault-runtime-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    runtimeVersion: "0.3.0",
    fetchImpl,
    config: { updateInitialDelayMs: 5_000 },
  });

  const first = await handle.checkNow({ manual: true });
  assert.equal(first.status, "available");
  assert.match(first.text, /0\.2\.0 is available/);
  assert.match(first.text, /update DeepSeek Harness before upgrading the plugin/);
  assert.equal(updateCalls, 0, "an incompatible release is never installed");
  assert.equal(injected.length, 1);
  assert.equal(readUpdateState(stateRoot, "vault-runtime-test").notice, null);
  assert.equal(readUpdateState(stateRoot, "vault-runtime-test").notifiedVersion, "0.2.0");

  const second = await handle.checkNow({ manual: true });
  assert.equal(second.status, "available");
  assert.equal(injected.length, 1, "each version is announced once");
  handle.dispose();
  for (const dispose of effects.reverse()) dispose?.();
});

test("disabled automatic checks still allow an explicit manual check", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-update-disabled-"));
  const { calls, fetchImpl } = updateFetch({ ...MANIFEST, version: "0.2.0" });
  const handle = installUpdateCheck({}, {
    plugin: "vault-disabled-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.2.0",
    stateRoot,
    notice: (text) => ({ text }),
    fetchImpl,
    config: { updateCheck: false },
  });
  const result = await handle.checkNow({ manual: true });
  assert.equal(result.status, "current");
  assert.equal(calls.length, 2);
  handle.dispose();
});

test("automatic mode checks after the initial delay, installs through DSH, then only asks for restart", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-auto-update-"));
  const { calls, fetchImpl } = updateFetch();
  const updates = [];
  const effects = [];
  let diskVersion = "0.1.0";
  let noticeAtUpdate;
  const manager = {
    async listBundles() {
      return [{ name: "dsh-vault", version: diskVersion, installed: true, update: "git" }];
    },
    async updateBundle(name, version, options) {
      updates.push({ name, version, options });
      noticeAtUpdate = readUpdateState(stateRoot, "vault-auto-test").notice?.text;
      diskVersion = version;
      return {
        from: "0.1.0",
        to: version,
        step: "install",
        result: { changed: true, application: "restart-required", stage: "install", target: name, version },
      };
    },
  };
  const ctx = {
    get(service) { return service === "pluginManager" ? manager : undefined; },
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
    on() { return () => {}; },
  };
  const handle = installUpdateCheck(ctx, {
    plugin: "vault-auto-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    runtimeVersion: "0.4.0-rc.2",
    fetchImpl,
    config: { updateInitialDelayMs: 90_000, updateCheckIntervalMs: 21_600_000 },
  });

  await t.mock.timers.tick(89_999);
  await flushAsyncWork();
  assert.equal(calls.length, 0, "nothing is checked before the initial delay");
  await t.mock.timers.tick(1);
  await flushAsyncWork();
  assert.equal(updates.length, 1);
  assert.match(noticeAtUpdate, /updating 0\.1\.0 -> 0\.2\.0 through DSH/);
  assert.deepEqual(updates[0], {
    name: "dsh-vault",
    version: "0.2.0",
    options: { spec: `github:XiaoWind/dsh-vault#${SHA}` },
  });

  await t.mock.timers.tick(21_600_000);
  await flushAsyncWork();
  assert.equal(updates.length, 1, "the on-disk target must not be installed repeatedly");
  assert.equal(calls.length, 4, "the six-hour cycle still checks GitHub");
  assert.match(readUpdateState(stateRoot, "vault-auto-test").notice.text, /restart DSH/);
  handle.dispose();
  for (const dispose of effects.reverse()) dispose?.();
});

test("link and file development installs are never overwritten", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-local-update-"));
  const { fetchImpl } = updateFetch();
  let updateCalls = 0;
  const manager = {
    async listBundles() {
      return [{ name: "dsh-vault", version: "0.1.0", installed: true }];
    },
    async updateBundle() { updateCalls += 1; },
  };
  const handle = installUpdateCheck({}, {
    plugin: "vault-local-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    runtimeVersion: "0.4.0-rc.2",
    fetchImpl,
    manager,
  });
  const result = await handle.checkNow({ manual: true });
  assert.equal(result.status, "local");
  assert.match(result.text, /not overwritten automatically/);
  assert.equal(updateCalls, 0);
  handle.dispose();
});

test("a check that could not reach the plugin manager retries in minutes, not a whole interval", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-unavailable-update-"));
  const { fetchImpl } = updateFetch();
  const updates = [];
  const effects = [];
  let managerReady = false;
  const manager = {
    async listBundles() {
      return [{ name: "dsh-vault", version: "0.1.0", installed: true, update: "git" }];
    },
    async updateBundle(name, version, options) {
      updates.push({ name, version, options });
      return {
        result: { changed: true, application: "restart-required", stage: "install", target: name, version },
      };
    },
  };
  const ctx = {
    // The startup check can fire before the plugin manager is composed.
    get(service) { return service === "pluginManager" && managerReady ? manager : undefined; },
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
    on() { return () => {}; },
  };
  const handle = installUpdateCheck(ctx, {
    plugin: "vault-unavailable-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    runtimeVersion: "0.4.0-rc.2",
    fetchImpl,
    config: { updateInitialDelayMs: 90_000, updateCheckIntervalMs: 21_600_000 },
  });

  await t.mock.timers.tick(90_000);
  await flushAsyncWork();
  assert.equal(updates.length, 0, "no manager, no install");

  managerReady = true;
  await t.mock.timers.tick(15 * 60_000);
  await flushAsyncWork();
  assert.equal(updates.length, 1, "the retry happens 15 minutes later, not after the six-hour interval");
  assert.equal(updates[0].version, "0.2.0");
  handle.dispose();
  for (const dispose of effects.reverse()) dispose?.();
});

test("the install runs outside an inherited HMR reload transaction", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-hmr-update-"));
  const { fetchImpl } = updateFetch();
  // Models HMR's AsyncLocalStorage: a hot-reloaded plugin's timers inherit the
  // store, so the manager's own runExclusive would refuse to start.
  let storeDepth = 1;
  let depthAtInstall;
  let exits = 0;
  const executing = {
    getStore() { return storeDepth > 0 ? true : undefined; },
    exit(operation) {
      exits += 1;
      const previous = storeDepth;
      storeDepth = 0;
      try { return operation(); } finally { storeDepth = previous; }
    },
  };
  const manager = {
    async listBundles() {
      return [{ name: "dsh-vault", version: "0.1.0", installed: true, update: "git" }];
    },
    async updateBundle(name, version) {
      depthAtInstall = storeDepth;
      if (storeDepth > 0) throw new Error("HMR transactions cannot be nested");
      return { result: { changed: true, application: "applied", stage: "install", target: name, version } };
    },
  };
  const ctx = {
    get(service) {
      if (service === "pluginManager") return manager;
      if (service === "hmr") return { executing };
      return undefined;
    },
    effect(fn) { return fn(); },
    on() { return () => {}; },
  };
  const handle = installUpdateCheck(ctx, {
    plugin: "vault-hmr-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    runtimeVersion: "0.4.0-rc.2",
    fetchImpl,
  });
  const result = await handle.checkNow({ manual: true });
  assert.equal(result.status, "updated");
  assert.equal(exits, 1, "HMR's own escape hatch is used exactly once");
  assert.equal(depthAtInstall, 0, "the manager sees a plain context, so runExclusive can start");
  handle.dispose();
});

test("a host without the HMR escape asks for one restart instead of looping", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-nested-update-"));
  const { fetchImpl } = updateFetch();
  const manager = {
    async listBundles() {
      return [{ name: "dsh-vault", version: "0.1.0", installed: true, update: "git" }];
    },
    async updateBundle() {
      throw new Error("HMR transactions cannot be nested");
    },
  };
  const handle = installUpdateCheck({}, {
    plugin: "vault-nested-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    runtimeVersion: "0.4.0-rc.2",
    fetchImpl,
    manager,
  });
  const result = await handle.checkNow({ manual: true });
  assert.equal(result.status, "error");
  const current = readUpdateState(stateRoot, "vault-nested-test");
  assert.match(current.notice.text, /Restart DSH once/);
  assert.match(current.lastError.message, /cannot be nested/);
  handle.dispose();
});

test("failed DSH installations remain retryable on the next check", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-failed-update-"));
  const { fetchImpl } = updateFetch();
  let updateCalls = 0;
  const manager = {
    async listBundles() {
      return [{ name: "dsh-vault", version: "0.1.0", installed: true, update: "git" }];
    },
    async updateBundle(name) {
      updateCalls += 1;
      return {
        result: {
          changed: false,
          application: "failed",
          stage: "install",
          target: name,
          error: { code: "operation-error", diagnostic: "synthetic install failure" },
        },
      };
    },
  };
  const handle = installUpdateCheck({}, {
    plugin: "vault-failure-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    runtimeVersion: "0.4.0-rc.2",
    fetchImpl,
    manager,
  });
  const first = await handle.checkNow({ manual: true });
  const firstNoticeAt = readUpdateState(stateRoot, "vault-failure-test").notice?.at;
  const second = await handle.checkNow({ manual: true });
  assert.equal(first.status, "error");
  assert.equal(second.status, "error");
  assert.equal(updateCalls, 2, "a failed installation is retried, not skipped");
  assert.match(readUpdateState(stateRoot, "vault-failure-test").lastError.message, /synthetic install failure/);
  const failedNotice = readUpdateState(stateRoot, "vault-failure-test").notice;
  assert.match(failedNotice.text, /automatic DSH update failed/);
  assert.match(failedNotice.text, /reinstall with github:XiaoWind\/dsh-vault#/);
  assert.equal(failedNotice.at, firstNoticeAt,
    "the same failure is not repeatedly injected on every retry");
  handle.dispose();
});

test("GitHub check failures produce a visible retry notice instead of only a log", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-offline-update-"));
  const handle = installUpdateCheck({}, {
    plugin: "vault-offline-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    fetchImpl: async () => { throw new Error("synthetic GitHub timeout"); },
  });
  const result = await handle.checkNow({ manual: true });
  assert.equal(result.status, "error");
  const current = readUpdateState(stateRoot, "vault-offline-test");
  assert.match(current.notice.text, /could not check GitHub/);
  assert.match(current.notice.text, /synthetic GitHub timeout/);
  assert.match(current.notice.text, /\/vault update/);
  assert.equal(current.notifiedVersion, "check-error");
  handle.dispose();
});

test("unpinned Git installs explain the one-time pinned migration instead of skipping silently", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "dsh-vault-unpinned-update-"));
  const { fetchImpl } = updateFetch();
  let updateCalls = 0;
  const manager = {
    async listBundles() {
      return [{
        name: "dsh-vault",
        version: "0.1.0",
        installed: true,
        availability: "profile",
        official: false,
        source: "github:XiaoWind/dsh-vault",
      }];
    },
    async updateBundle() { updateCalls += 1; },
  };
  const handle = installUpdateCheck({}, {
    plugin: "vault-unpinned-test",
    packageName: "dsh-vault",
    repo: "XiaoWind/dsh-vault",
    currentVersion: "0.1.0",
    stateRoot,
    notice: (text) => ({ text }),
    runtimeVersion: "0.4.0-rc.2",
    fetchImpl,
    manager,
  });
  const result = await handle.checkNow({ manual: true });
  assert.equal(result.status, "unpinned");
  assert.equal(updateCalls, 0);
  assert.match(result.text, /not pinned to a full commit/);
  assert.match(result.text, new RegExp(`github:XiaoWind/dsh-vault#${SHA}`));
  const current = readUpdateState(stateRoot, "vault-unpinned-test");
  assert.equal(current.notifiedVersion, "0.2.0:unpinned");
  assert.match(current.notice.text, /Reinstall once/);
  handle.dispose();
});
