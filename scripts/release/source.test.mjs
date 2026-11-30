import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildSource, ICON_ASSET, validateInfo, validateSource } from "./source.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const INFO = Object.freeze({
  name: "Temufy",
  bundleIdentifier: "com.sergiodpsteam.temufy",
  version: "1.0.0",
  buildVersion: "7",
  minOSVersion: "15.1",
  privacy: { NSMicrophoneUsageDescription: "Allow $(PRODUCT_NAME) to access your microphone" },
  entitlements: [],
});
const build = (overrides = {}) => buildSource({ info: { ...INFO, ...overrides }, ipaSize: 18_000_000, tag: "v1.0.0-12", repository: "SergioDPal/ipa-builder", date: "2026-11-30" });

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "source-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("source.json lists Temufy from the built app, with this release's own download links", () => {
  const source = build();
  assert.deepEqual(validateSource(source), []);
  assert.equal(source.name, "Temufy");
  const [app] = source.apps;
  assert.equal(app.bundleIdentifier, "com.sergiodpsteam.temufy");
  assert.equal(app.developerName, "SergioDPal");
  assert.deepEqual(app.versions, [{
    version: "1.0.0",
    buildVersion: "7",
    date: "2026-11-30",
    size: 18_000_000,
    downloadURL: "https://github.com/SergioDPal/ipa-builder/releases/download/v1.0.0-12/Temufy.ipa",
    minOSVersion: "15.1",
  }]);
  assert.equal(app.iconURL, `https://github.com/SergioDPal/ipa-builder/releases/download/v1.0.0-12/${ICON_ASSET}`);
  assert.equal(source.iconURL, app.iconURL);
  assert.deepEqual(app.appPermissions, { entitlements: [], privacy: INFO.privacy });
  assert.doesNotMatch(JSON.stringify(source), /latest|workers\.dev/, "no moving links, no Worker URL");
});

test("the description points people to their own setup, never a shared server", () => {
  const [app] = build().apps;
  assert.match(app.localizedDescription, /your own Cloudflare account/);
  assert.match(app.localizedDescription, /your own Worker/);
});

test("tags are encoded in links, and a missing minimum iOS version is simply left out", () => {
  const source = buildSource({ info: { ...INFO, minOSVersion: undefined }, ipaSize: 1, tag: "v1.0.0-dry run", repository: "o/r", date: "2026-11-30" });
  assert.equal(source.apps[0].versions[0].downloadURL, "https://github.com/o/r/releases/download/v1.0.0-dry%20run/Temufy.ipa");
  assert.equal("minOSVersion" in source.apps[0].versions[0], false);
  assert.deepEqual(validateSource(source), []);
});

test("app info that can't describe the app stops the build", () => {
  assert.deepEqual(validateInfo(INFO), []);
  for (const [overrides, problem] of [
    [{ bundleIdentifier: "" }, /bundleIdentifier is missing/],
    [{ bundleIdentifier: "not a bundle id" }, /isn't a bundle ID/],
    [{ version: undefined }, /version is missing/],
    [{ buildVersion: " " }, /buildVersion is missing/],
    [{ minOSVersion: "fifteen" }, /minOSVersion isn't a version/],
    [{ entitlements: "none" }, /entitlements must be a list/],
    [{ privacy: { NSMicrophoneUsageDescription: "" } }, /has no text/],
    [{ privacy: { CFBundleName: "Temufy" } }, /isn't a usage description/],
  ]) {
    assert.throws(() => build(overrides), problem, JSON.stringify(overrides));
  }
  assert.throws(() => buildSource({ info: INFO, ipaSize: 1, tag: "v1", repository: "nope", date: "2026-11-30" }), /owner\/repo/);
  assert.throws(() => buildSource({ info: INFO, ipaSize: 1, tag: "", repository: "o/r", date: "2026-11-30" }), /tag is required/);
});

test("the validator catches every required field AltStore lists", () => {
  const broken = (mutate) => {
    const source = structuredClone(build());
    mutate(source);
    return validateSource(source).join("; ");
  };
  assert.match(broken((source) => { delete source.name; }), /source name is missing/);
  assert.match(broken((source) => { source.apps = []; }), /no apps/);
  assert.match(broken((source) => { delete source.apps[0].developerName; }), /developerName is missing/);
  assert.match(broken((source) => { source.apps[0].iconURL = "http://insecure/icon.png"; }), /iconURL must be an https URL/);
  assert.match(broken((source) => { delete source.apps[0].appPermissions; }), /appPermissions must have/);
  assert.match(broken((source) => { source.apps[0].versions = []; }), /no versions/);
  assert.match(broken((source) => { source.apps[0].versions[0].date = "30/11/2026"; }), /ISO 8601/);
  assert.match(broken((source) => { source.apps[0].versions[0].size = 0; }), /positive number of bytes/);
  assert.match(broken((source) => { source.apps[0].versions[0].downloadURL = "ftp://x"; }), /downloadURL must be an https URL/);
  assert.deepEqual(validateSource(build()), []);
});

test("the command writes a valid source.json for the built .ipa", async (t) => {
  const dir = await temp(t);
  await writeFile(join(dir, "ios-info.json"), JSON.stringify(INFO));
  await writeFile(join(dir, "Temufy.ipa"), Buffer.alloc(1234));
  const result = spawnSync(process.execPath, [join(here, "source.mjs"), "--info", join(dir, "ios-info.json"), "--ipa", join(dir, "Temufy.ipa"), "--tag", "v1.0.0-3", "--out", join(dir, "source.json")], {
    encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: "SergioDPal/ipa-builder" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /com\.sergiodpsteam\.temufy 1\.0\.0 \(7\), 1234 bytes, 0 entitlements, 1 privacy descriptions/);
  const source = JSON.parse(await readFile(join(dir, "source.json"), "utf8"));
  assert.deepEqual(validateSource(source), []);
  assert.equal(source.apps[0].versions[0].size, 1234);
  assert.match(source.apps[0].versions[0].date, /^\d{4}-\d{2}-\d{2}$/);

  await writeFile(join(dir, "ios-info.json"), JSON.stringify({ ...INFO, bundleIdentifier: "" }));
  const bad = spawnSync(process.execPath, [join(here, "source.mjs"), "--info", join(dir, "ios-info.json"), "--ipa", join(dir, "Temufy.ipa"), "--tag", "v1.0.0-3", "--out", join(dir, "bad.json")], {
    encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: "SergioDPal/ipa-builder" },
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /::error::Can't build source\.json: bundleIdentifier is missing/);
});

// Stubs for the macOS tools: the test Info.plist is already JSON, so "converting" just prints it.
async function iosTools(t, { signed = null } = {}) {
  const dir = await temp(t);
  const plutil = join(dir, "plutil");
  const codesign = join(dir, "codesign");
  await writeFile(plutil, '#!/usr/bin/env bash\nlast="${@: -1}"\nif [ "$last" = "-" ]; then cat; else cat "$last"; fi\n');
  await writeFile(codesign, signed === null ? '#!/usr/bin/env bash\necho "code object is not signed at all" >&2\nexit 1\n' : `#!/usr/bin/env bash\ncat <<'OUT'\n${JSON.stringify(signed)}\nOUT\n`);
  await chmod(plutil, 0o755);
  await chmod(codesign, 0o755);
  return { PLUTIL: plutil, CODESIGN: codesign };
}

async function fakeApp(t, plist) {
  const app = join(await temp(t), "Temufy.app");
  await mkdir(app);
  if (plist) await writeFile(join(app, "Info.plist"), JSON.stringify(plist));
  return app;
}

const PLIST = {
  CFBundleDisplayName: "Temufy",
  CFBundleName: "Temufy",
  CFBundleIdentifier: "com.sergiodpsteam.temufy",
  CFBundleShortVersionString: "1.0.0",
  CFBundleVersion: "7",
  MinimumOSVersion: "15.1",
  NSMicrophoneUsageDescription: "Allow $(PRODUCT_NAME) to access your microphone",
  UIBackgroundModes: ["audio"],
  NSAppTransportSecurity: { NSAllowsArbitraryLoads: false },
};

test("ios-info reads the app's identity and privacy texts, and an unsigned app has no entitlements", async (t) => {
  const app = await fakeApp(t, PLIST);
  const out = join(dirname(app), "info.json");
  const result = spawnSync("bash", [join(here, "ios-info.sh"), app, out], { encoding: "utf8", env: { ...process.env, ...(await iosTools(t)) } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const info = JSON.parse(await readFile(out, "utf8"));
  assert.deepEqual(info, {
    name: "Temufy", bundleIdentifier: "com.sergiodpsteam.temufy", version: "1.0.0", buildVersion: "7", minOSVersion: "15.1",
    privacy: { NSMicrophoneUsageDescription: "Allow $(PRODUCT_NAME) to access your microphone" }, entitlements: [],
  });
  assert.deepEqual(validateInfo(info), []);
  assert.match(result.stdout, /iOS app: com\.sergiodpsteam\.temufy 1\.0\.0 \(7\), iOS 15\.1\+, 1 privacy descriptions, 0 entitlements/);
});

test("ios-info lists the entitlements a signed app carries", async (t) => {
  const app = await fakeApp(t, PLIST);
  const out = join(dirname(app), "info.json");
  const tools = await iosTools(t, { signed: { "application-identifier": "X.com.sergiodpsteam.temufy", "get-task-allow": true } });
  const result = spawnSync("bash", [join(here, "ios-info.sh"), app, out], { encoding: "utf8", env: { ...process.env, ...tools } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(await readFile(out, "utf8")).entitlements, ["application-identifier", "get-task-allow"]);
});

test("ios-info fails without an Info.plist", async (t) => {
  const app = await fakeApp(t, null);
  const result = spawnSync("bash", [join(here, "ios-info.sh"), app, join(dirname(app), "info.json")], { encoding: "utf8", env: { ...process.env, ...(await iosTools(t)) } });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /has no Info\.plist/);
});
