// Tests for the shell checks the release build runs on public apps.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  const leaky = await app(t, "Hamstr.apk", { "assets/index.android.bundle": `var a="${URL}/api";` });
  const result = run("public-build-check.sh", ["built", leaky], { PERSONAL_URL: URL });
  assert.equal(result.code, 1);
  assert.match(result.out, /Hamstr\.apk contains the personal Worker URL/);
  assert.ok(!result.out.includes(URL), "the URL itself is never printed");

  const clean = await app(t, "Hamstr.ipa", { "Payload/Hamstr.app/main.jsbundle": "var placeholder='https://your-worker.workers.dev';" });
  const ok = run("public-build-check.sh", ["built", clean], { PERSONAL_URL: URL });
  assert.equal(ok.code, 0, ok.out);
});

test("built: a missing or empty app fails", async (t) => {
  const dir = await temp(t);
  await writeFile(join(dir, "Hamstr.apk"), "");
  assert.equal(run("public-build-check.sh", ["built", join(dir, "Hamstr.apk")], { PERSONAL_URL: URL }).code, 1);
  assert.equal(run("public-build-check.sh", ["built", join(dir, "nope.apk")], { PERSONAL_URL: URL }).code, 1);
});

test("built: searches an unpacked desktop app folder as it is, never printing the URL", async (t) => {
  const dir = await temp(t);
  const resources = join(dir, "Hamstr Music.app", "Contents", "Resources");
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
  const archive = await app(t, "Hamstr.ipa", { "Payload/Hamstr.app/main.jsbundle": "clean" });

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
  const apk = join(dir, "Hamstr.apk");
  await writeFile(apk, "signed APK fixture");
  return { apk, env: { AAPT2: aapt2, APKSIGNER: apksigner } };
}

const BADGING = "package: name='com.myhamstr.app' versionCode='7' versionName='1.0.0' platformBuildVersionName='15'";
const DIGEST = "ab".repeat(32);
const CERTS = `Signer #1 certificate DN: CN=Android\nSigner #1 certificate SHA-256 digest: ${DIGEST}\nSigner #1 certificate SHA-1 digest: ${"cd".repeat(20)}`;
const colons = DIGEST.toUpperCase().match(/../g).join(":");

test("android: the expected key passes, whatever the fingerprint's format", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: CERTS });
  for (const expected of [DIGEST, colons]) {
    const result = run("android-check.sh", ["apk", tools.apk], { ...tools.env, EXPECTED_CERT_SHA256: expected, REQUIRE_PIN: "true" });
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /com\.myhamstr\.app 1\.0\.0 \(versionCode 7\)/);
    assert.match(result.out, /Signed with the expected key/);
  }
});

test("android: writes schema 1 metadata for the checked APK", async (t) => {
  const { apk, env } = await androidTools(t, { badging: BADGING, certs: CERTS });
  const result = run("android-check.sh", ["apk", apk], { ...env, EXPECTED_CERT_SHA256: DIGEST, REQUIRE_PIN: "true" });
  assert.equal(result.code, 0, result.out);
  const bytes = await readFile(apk);
  assert.deepEqual(JSON.parse(await readFile(apk + ".json", "utf8")), {
    schema: 1,
    package: "com.myhamstr.app",
    versionCode: 7,
    versionName: "1.0.0",
    apk: { name: "Hamstr.apk", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
  });
});

test("android: a different key fails", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: CERTS });
  const result = run("android-check.sh", ["apk", tools.apk], { ...tools.env, EXPECTED_CERT_SHA256: "ef".repeat(32) });
  assert.equal(result.code, 1);
  assert.match(result.out, /signed with a different key/);
  await assert.rejects(readFile(tools.apk + ".json"), { code: "ENOENT" });
});

test("android: no pinned key fails release runs and only warns elsewhere", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: CERTS });
  const strict = run("android-check.sh", ["apk", tools.apk], { ...tools.env, REQUIRE_PIN: "true" });
  assert.equal(strict.code, 1);
  assert.match(strict.out, /::error::ANDROID_SIGNING_CERT_SHA256 isn't set/);
  const relaxed = run("android-check.sh", ["apk", tools.apk], tools.env);
  assert.equal(relaxed.code, 0);
  assert.match(relaxed.out, /::warning::ANDROID_SIGNING_CERT_SHA256 isn't set/);
});

test("android: wrong package, an invalid signature or several signers fail", async (t) => {
  for (const packageName of ["com.sergiodpsteam.temufy", "com.example.other"]) {
    const other = await androidTools(t, { badging: BADGING.replace("com.myhamstr.app", packageName), certs: CERTS });
    const rejected = run("android-check.sh", ["apk", other.apk], { ...other.env, EXPECTED_CERT_SHA256: DIGEST });
    assert.equal(rejected.code, 1);
    assert.ok(rejected.out.includes(`is ${packageName}, expected com.myhamstr.app`));
  }
  const invalid = await androidTools(t, { badging: BADGING, verifyFails: true });
  const rejected = run("android-check.sh", ["apk", invalid.apk], { ...invalid.env, EXPECTED_CERT_SHA256: DIGEST });
  assert.equal(rejected.code, 1);
  assert.match(rejected.out, /apksigner rejected the signature of Hamstr\.apk:\n {2}DOES NOT VERIFY/);
  const two = await androidTools(t, { badging: BADGING, certs: `${CERTS}\nSigner #2 certificate SHA-256 digest: ${"ef".repeat(32)}` });
  const twoResult = run("android-check.sh", ["apk", two.apk], { ...two.env, EXPECTED_CERT_SHA256: DIGEST });
  assert.match(twoResult.out, /Expected exactly one signing key in Hamstr\.apk, found 2/);
});

test("android: reads apksigner's output from stderr, with colons, and shows it", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: CERTS.replace(DIGEST, colons), toStderr: true });
  const result = run("android-check.sh", ["apk", tools.apk], { ...tools.env, EXPECTED_CERT_SHA256: DIGEST, REQUIRE_PIN: "true" });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /apksigner certificate lines:\n {2}Signer #1 certificate DN: CN=Android/);
  assert.ok(!result.out.includes("loadLibrary"), "Java warnings are filtered out");
});

test("android: the same key listed once per signature scheme counts once; a source stamp is ignored", async (t) => {
  const perScheme = `${CERTS}\nSigner (minSdkVersion=28) certificate SHA-256 digest: ${DIGEST}\nSource Stamp Signer certificate SHA-256 digest: ${"ef".repeat(32)}`;
  const tools = await androidTools(t, { badging: BADGING, certs: perScheme });
  const result = run("android-check.sh", ["apk", tools.apk], { ...tools.env, EXPECTED_CERT_SHA256: DIGEST, REQUIRE_PIN: "true" });
  assert.equal(result.code, 0, result.out);
});

test("android: output with no recognisable key fails and shows what apksigner printed", async (t) => {
  const tools = await androidTools(t, { badging: BADGING, certs: "Verifies\nSomething unexpected" });
  const result = run("android-check.sh", ["apk", tools.apk], { ...tools.env, EXPECTED_CERT_SHA256: DIGEST });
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
  const result = run("android-check.sh", ["apk", "Hamstr.apk"], { AAPT2: aapt2, APKSIGNER: aapt2, EXPECTED_CERT_SHA256: "abc" });
  assert.equal(result.code, 1);
  assert.equal(spawnSync("test", ["-e", marker]).status, 1, "the APK wasn't inspected");
});

test("android: a missing, non-numeric or zero versionCode fails", async (t) => {
  for (const badging of [
    "package: name='com.myhamstr.app' versionName='1.0.0'",
    BADGING.replace("versionCode='7'", "versionCode='abc'"),
    BADGING.replace("versionCode='7'", "versionCode='0'"),
    BADGING.replace("versionCode='7'", "versionCode=''"),
  ]) {
    const tools = await androidTools(t, { badging, certs: CERTS });
    const result = run("android-check.sh", ["apk", tools.apk], { ...tools.env, EXPECTED_CERT_SHA256: DIGEST, REQUIRE_PIN: "true" });
    assert.equal(result.code, 1, badging);
    assert.match(result.out, /has no valid versionCode .* must be a positive integer/);
    await assert.rejects(readFile(tools.apk + ".json"), { code: "ENOENT" });
  }
});

test("android: no subcommand prints usage", () => {
  const result = run("android-check.sh", ["Hamstr.apk"]);
  assert.equal(result.code, 2);
  assert.match(result.out, /usage: android-check\.sh pin \| apk <Hamstr\.apk>/);
});

test("the desktop builds produce exactly the desktop files a release requires", async () => {
  const workflow = await readFile(join(here, "..", "..", ".github", "workflows", "release-build.yml"), "utf8");
  const built = [...workflow.matchAll(/^\s+file: (Hamstr-Music-\S+)$/gm)].map((match) => match[1]).sort();
  const required = REQUIRED_ASSETS.filter((name) => name.startsWith("Hamstr-Music-")).sort();
  assert.deepEqual(built, required);
  // One job per OS and chip, with the resource tree checked by the shared build script.
  for (const [file, runner, arch, resources] of [
    ["Hamstr-Music-Windows.exe", "windows-latest", "x64", "dist/win-unpacked/resources"],
    ["Hamstr-Music-macOS-arm64.dmg", "macos-latest", "arm64", '"dist/mac-arm64/Hamstr Music.app/Contents/Resources"'],
    ["Hamstr-Music-macOS-x64.dmg", "macos-15-intel", "x64", '"dist/mac/Hamstr Music.app/Contents/Resources"'],
    ["Hamstr-Music-Linux.AppImage", "ubuntu-latest", "x64", "dist/linux-unpacked/resources"],
  ]) {
    const entry = workflow.split("- runner: ").find((block) => block.includes(`file: ${file}\n`));
    assert.ok(entry.startsWith(`${runner}\n`), file);
    assert.ok(entry.includes(`arch: ${arch}\n`), file);
    assert.ok(entry.includes(`resources: ${resources}\n`), file);
  }
  assert.match(workflow, /HAMSTR_PACKAGED: "1"/);
});
