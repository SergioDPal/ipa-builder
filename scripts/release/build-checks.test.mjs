// Tests for the shell checks the release build runs on public apps.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { REQUIRED_ASSETS } from "./publish.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const run = (script, args, env = {}) => {
  const result = spawnSync("bash", [join(here, script), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  return { code: result.status, out: result.stdout + result.stderr };
};

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "build-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A zip "app" with the given files, made with the system zip tool.
async function app(t, name, files) {
  const dir = await temp(t);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, "content", path)), { recursive: true });
    await writeFile(join(dir, "content", path), content);
  }
  const archive = join(dir, name);
  const zipped = spawnSync("zip", ["-qr", archive, "."], { cwd: join(dir, "content") });
  assert.equal(zipped.status, 0, "zip is needed for these tests");
  return archive;
}

const URL = "https://my-own-worker.example.workers.dev";

test("preflight: passes with no Worker URL and only the .env.example template", async (t) => {
  const dir = await temp(t);
  await writeFile(join(dir, ".env.example"), "EXPO_PUBLIC_API_BASE_URL=");
  const result = run("public-build-check.sh", ["preflight", dir], { EXPO_PUBLIC_API_BASE_URL: "" });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /No Worker URL configured/);
});

test("preflight: refuses a Worker URL in the environment or an env file Expo would load", async (t) => {
  const dir = await temp(t);
  assert.equal(run("public-build-check.sh", ["preflight", dir], { EXPO_PUBLIC_API_BASE_URL: URL }).code, 1);
  for (const name of [".env", ".env.local", ".env.production"]) {
    const withFile = await temp(t);
    await writeFile(join(withFile, name), `EXPO_PUBLIC_API_BASE_URL=${URL}`);
    const result = run("public-build-check.sh", ["preflight", withFile]);
    assert.equal(result.code, 1, name);
    assert.match(result.out, new RegExp(`contains \\${name}`));
  }
});

test("built: finds the personal URL inside a zipped app (apk or ipa) without printing it", async (t) => {
  const leaky = await app(t, "Temufy.apk", { "assets/index.android.bundle": `var a="${URL}/api";` });
  const result = run("public-build-check.sh", ["built", leaky], { PERSONAL_URL: URL });
  assert.equal(result.code, 1);
  assert.match(result.out, /Temufy\.apk contains the personal Worker URL/);
  assert.ok(!result.out.includes(URL), "the URL itself is never printed");

  const clean = await app(t, "Temufy.ipa", { "Payload/Temufy.app/main.jsbundle": "var placeholder='https://your-worker.workers.dev';" });
  const ok = run("public-build-check.sh", ["built", clean], { PERSONAL_URL: URL });
  assert.equal(ok.code, 0, ok.out);
});

test("built: a missing or empty app fails", async (t) => {
  const dir = await temp(t);
  await writeFile(join(dir, "Temufy.apk"), "");
  assert.equal(run("public-build-check.sh", ["built", join(dir, "Temufy.apk")], { PERSONAL_URL: URL }).code, 1);
  assert.equal(run("public-build-check.sh", ["built", join(dir, "nope.apk")], { PERSONAL_URL: URL }).code, 1);
});

test("built: searches an unpacked desktop app folder as it is, never printing the URL", async (t) => {
  const dir = await temp(t);
  const resources = join(dir, "Temufy Setup.app", "Contents", "Resources");
  await mkdir(join(resources, "backend"), { recursive: true });
  await writeFile(join(resources, "backend", "wrangler.jsonc"), '{ "name": "temufy" }');
  const ok = run("public-build-check.sh", ["built", resources], { PERSONAL_URL: URL });
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /The personal Worker URL isn't in Resources/);

  await writeFile(join(resources, "backend", "routes.json"), JSON.stringify({ route: URL }));
  const leaky = run("public-build-check.sh", ["built", resources], { PERSONAL_URL: URL });
  assert.equal(leaky.code, 1);
  assert.match(leaky.out, /Resources contains the personal Worker URL/);
  assert.ok(!leaky.out.includes(URL), "the URL itself is never printed");
  assert.ok(!leaky.out.includes("routes.json"), "no file name hints at where it was found");
});

test("built: rejects scan errors for directories and archives without printing grep output", async (t) => {
  const bin = await temp(t);
  const grep = join(bin, "grep");
  const privatePath = "private/worker-config.json";
  await writeFile(grep, `#!/usr/bin/env bash\necho "${URL}"\necho "${privatePath}" >&2\nexit 2\n`);
  await chmod(grep, 0o755);

  const resources = await temp(t);
  await writeFile(join(resources, "main.js"), "clean");
  const archive = await app(t, "Temufy.ipa", { "Payload/Temufy.app/main.jsbundle": "clean" });

  for (const target of [resources, archive]) {
    const result = run("public-build-check.sh", ["built", target], {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      PERSONAL_URL: URL,
    });
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, /The personal Worker URL scan failed/);
    assert.doesNotMatch(result.out, /The personal Worker URL isn't in/);
    assert.ok(!result.out.includes(URL), "grep stdout is suppressed");
    assert.ok(!result.out.includes(privatePath), "grep stderr is suppressed");
  }
});

test("built: an empty app folder fails", async (t) => {
  const dir = await temp(t);
  await mkdir(join(dir, "resources", "backend"), { recursive: true });
  const result = run("public-build-check.sh", ["built", join(dir, "resources")], { PERSONAL_URL: URL });
  assert.equal(result.code, 1);
  assert.match(result.out, /has no files/);
});

// Stub aapt2 and apksigner, so the Android checks run without the Android SDK.
async function androidTools(t, { badging, certs, verifyFails = false, toStderr = false }) {
  const dir = await temp(t);
  const aapt2 = join(dir, "aapt2");
  const apksigner = join(dir, "apksigner");
  await writeFile(aapt2, `#!/usr/bin/env bash\ncat <<'OUT'\n${badging}\nOUT\n`);
  await writeFile(apksigner, `#!/usr/bin/env bash\necho "WARNING: java.lang.System::loadLibrary has been called" >&2\n${verifyFails ? 'echo "DOES NOT VERIFY" >&2; exit 1' : `cat <<'OUT'${toStderr ? " >&2" : ""}\n${certs}\nOUT`}\n`);
  await chmod(aapt2, 0o755);
  await chmod(apksigner, 0o755);
  return { AAPT2: aapt2, APKSIGNER: apksigner };
}

const BADGING = "package: name='com.sergiodpsteam.temufy' versionCode='7' versionName='1.0.0' platformBuildVersionName='15'";
const DIGEST = "ab".repeat(32);
const CERTS = `Signer #1 certificate DN: CN=Android\nSigner #1 certificate SHA-256 digest: ${DIGEST}\nSigner #1 certificate SHA-1 digest: ${"cd".repeat(20)}`;
const colons = DIGEST.toUpperCase().match(/../g).join(":");

test("android: the expected key passes, whatever the fingerprint's format", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: CERTS });
  for (const expected of [DIGEST, colons]) {
    const result = run("android-check.sh", ["apk", "Temufy.apk"], { ...tools, EXPECTED_CERT_SHA256: expected, REQUIRE_PIN: "true" });
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /com\.sergiodpsteam\.temufy 1\.0\.0 \(versionCode 7\)/);
    assert.match(result.out, /Signed with the expected key/);
  }
});

test("android: a different key fails", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: CERTS });
  const result = run("android-check.sh", ["apk", "Temufy.apk"], { ...tools, EXPECTED_CERT_SHA256: "ef".repeat(32) });
  assert.equal(result.code, 1);
  assert.match(result.out, /signed with a different key/);
});

test("android: no pinned key fails release runs and only warns elsewhere", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: CERTS });
  const strict = run("android-check.sh", ["apk", "Temufy.apk"], { ...tools, REQUIRE_PIN: "true" });
  assert.equal(strict.code, 1);
  assert.match(strict.out, /::error::ANDROID_SIGNING_CERT_SHA256 isn't set/);
  const relaxed = run("android-check.sh", ["apk", "Temufy.apk"], tools);
  assert.equal(relaxed.code, 0);
  assert.match(relaxed.out, /::warning::ANDROID_SIGNING_CERT_SHA256 isn't set/);
});

test("android: wrong package, an invalid signature or several signers fail", async (t) => {
  const other = await androidTools(t, { badging: BADGING.replace("com.sergiodpsteam.temufy", "com.example.other"), certs: CERTS });
  assert.match(run("android-check.sh", ["apk", "Temufy.apk"], { ...other, EXPECTED_CERT_SHA256: DIGEST }).out, /is com\.example\.other, expected com\.sergiodpsteam\.temufy/);
  const invalid = await androidTools(t, { badging: BADGING, verifyFails: true });
  const rejected = run("android-check.sh", ["apk", "Temufy.apk"], { ...invalid, EXPECTED_CERT_SHA256: DIGEST });
  assert.equal(rejected.code, 1);
  assert.match(rejected.out, /apksigner rejected the signature of Temufy\.apk:\n {2}DOES NOT VERIFY/);
  const two = await androidTools(t, { badging: BADGING, certs: `${CERTS}\nSigner #2 certificate SHA-256 digest: ${"ef".repeat(32)}` });
  const twoResult = run("android-check.sh", ["apk", "Temufy.apk"], { ...two, EXPECTED_CERT_SHA256: DIGEST });
  assert.match(twoResult.out, /Expected exactly one signing key in Temufy\.apk, found 2/);
});

test("android: reads apksigner's output from stderr, with colons, and shows it", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: CERTS.replace(DIGEST, colons), toStderr: true });
  const result = run("android-check.sh", ["apk", "Temufy.apk"], { ...tools, EXPECTED_CERT_SHA256: DIGEST, REQUIRE_PIN: "true" });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /apksigner certificate lines:\n {2}Signer #1 certificate DN: CN=Android/);
  assert.ok(!result.out.includes("loadLibrary"), "Java warnings are filtered out");
});

test("android: the same key listed once per signature scheme counts once; a source stamp is ignored", async (t) => {
  const perScheme = `${CERTS}\nSigner (minSdkVersion=28) certificate SHA-256 digest: ${DIGEST}\nSource Stamp Signer certificate SHA-256 digest: ${"ef".repeat(32)}`;
  const tools = await androidTools(t, { badging: BADGING, certs: perScheme });
  const result = run("android-check.sh", ["apk", "Temufy.apk"], { ...tools, EXPECTED_CERT_SHA256: DIGEST, REQUIRE_PIN: "true" });
  assert.equal(result.code, 0, result.out);
});

test("android: output with no recognisable key fails and shows what apksigner printed", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: "Verifies\nSomething unexpected" });
  const result = run("android-check.sh", ["apk", "Temufy.apk"], { ...tools, EXPECTED_CERT_SHA256: DIGEST });
  assert.equal(result.code, 1);
  assert.match(result.out, /found 0\. apksigner said:\n {2}Verifies\n {2}Something unexpected/);
});

test("android pin: a valid fingerprint passes before the build, plain or with colons", () => {
  for (const pin of [DIGEST, colons, ` ${colons.toLowerCase()} `]) {
    const result = run("android-check.sh", ["pin"], { EXPECTED_CERT_SHA256: pin, REQUIRE_PIN: "true" });
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /pin is a valid SHA-256 fingerprint/);
  }
});

test("android pin: missing fails release runs early and only warns in optional mode", () => {
  const strict = run("android-check.sh", ["pin"], { REQUIRE_PIN: "true" });
  assert.equal(strict.code, 1);
  assert.match(strict.out, /::error::ANDROID_SIGNING_CERT_SHA256 isn't set/);
  const optional = run("android-check.sh", ["pin"], {});
  assert.equal(optional.code, 0, optional.out);
  assert.match(optional.out, /::warning::ANDROID_SIGNING_CERT_SHA256 isn't set/);
});

test("android pin: a malformed fingerprint fails in both modes, before and after the build", async (t) => {
  for (const pin of ["abc", DIGEST.slice(1), "zz".repeat(32), `${DIGEST}00`]) {
    for (const requirePin of ["true", "false"]) {
      const result = run("android-check.sh", ["pin"], { EXPECTED_CERT_SHA256: pin, REQUIRE_PIN: requirePin });
      assert.equal(result.code, 1, `${pin} ${requirePin}`);
      assert.match(result.out, /isn't a SHA-256 fingerprint/);
    }
  }
  // After the build too, without even looking at the APK.
  const dir = await temp(t);
  const marker = join(dir, "aapt2-ran");
  const aapt2 = join(dir, "aapt2");
  await writeFile(aapt2, `#!/usr/bin/env bash\ntouch "${marker}"\n`);
  await chmod(aapt2, 0o755);
  const result = run("android-check.sh", ["apk", "Temufy.apk"], { AAPT2: aapt2, APKSIGNER: aapt2, EXPECTED_CERT_SHA256: "abc" });
  assert.equal(result.code, 1);
  assert.equal(spawnSync("test", ["-e", marker]).status, 1, "the APK wasn't inspected");
});

test("android: a missing, non-numeric or zero versionCode fails", async (t) => {
  for (const badging of [
    "package: name='com.sergiodpsteam.temufy' versionName='1.0.0'",
    BADGING.replace("versionCode='7'", "versionCode='abc'"),
    BADGING.replace("versionCode='7'", "versionCode='0'"),
    BADGING.replace("versionCode='7'", "versionCode=''"),
  ]) {
    const tools = await androidTools(t, { badging, certs: CERTS });
    const result = run("android-check.sh", ["apk", "Temufy.apk"], { ...tools, EXPECTED_CERT_SHA256: DIGEST, REQUIRE_PIN: "true" });
    assert.equal(result.code, 1, badging);
    assert.match(result.out, /has no valid versionCode .* must be a positive integer/);
  }
});

test("android: no subcommand prints usage", () => {
  const result = run("android-check.sh", ["Temufy.apk"]);
  assert.equal(result.code, 2);
  assert.match(result.out, /usage: android-check\.sh pin \| apk <Temufy\.apk>/);
});

test("the desktop builds produce exactly the desktop files a release requires", async () => {
  const workflow = await readFile(join(here, "..", "..", ".github", "workflows", "release-build.yml"), "utf8");
  const built = [...workflow.matchAll(/^\s+file: (Temufy-Setup-\S+)$/gm)].map((match) => match[1]).sort();
  const required = REQUIRED_ASSETS.filter((name) => name.startsWith("Temufy-Setup-")).sort();
  assert.deepEqual(built, required);
  // One job per OS and chip, each checking it runs where it should.
  for (const [file, runner, arch] of [
    ["Temufy-Setup-Windows.exe", "windows-latest", "x64"],
    ["Temufy-Setup-macOS-arm64.dmg", "macos-latest", "arm64"],
    ["Temufy-Setup-macOS-x64.dmg", "macos-15-intel", "x64"],
    ["Temufy-Setup-Linux.AppImage", "ubuntu-latest", "x64"],
  ]) {
    assert.match(workflow, new RegExp(`- runner: ${runner}\\n\\s+file: ${file.replaceAll(".", "\\.")}\\n\\s+arch: ${arch}\\n`), file);
  }
});
