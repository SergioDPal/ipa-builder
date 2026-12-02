import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { client, downloadArtifacts, waitForBuild } from "./codemagic.mjs";
import { makeProvenance, PROVENANCE_FILE, sha256, verifyProvenance } from "./provenance.mjs";
import { check, decide, findJob, NOT_ACQUIRED } from "./runner-check.mjs";

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// ---- runner-check.mjs: the fallback only replaces a job GitHub never gave a runner. ----

// What the Actions API returned for the iOS job in runs 46651698248 and 46720516918.
const NO_RUNNER = Object.freeze({ id: 1, name: "Build / iOS (Temufy.ipa)", status: "completed", conclusion: "cancelled", steps: [], runner_id: null, runner_name: "" });
const NOT_ACQUIRED_ANNOTATIONS = [
  { annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" },
  { annotation_level: "notice", message: "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times." },
];

test("the fallback runs when GitHub never assigned a runner", () => {
  assert.deepEqual(decide(NO_RUNNER, NOT_ACQUIRED_ANNOTATIONS), { needed: true, reason: "GitHub never assigned a runner to the job" });
});

test("no fallback when the GitHub job succeeded, failed or timed out", () => {
  assert.equal(decide({ ...NO_RUNNER, conclusion: "success", steps: [{}], runner_id: 5 }, []).needed, false);
  assert.equal(decide({ ...NO_RUNNER, conclusion: "failure", steps: [{}], runner_id: 5 }, []).needed, false);
  assert.equal(decide({ ...NO_RUNNER, conclusion: "timed_out", steps: [{}], runner_id: 5 }, NOT_ACQUIRED_ANNOTATIONS).needed, false);
  assert.equal(decide({ ...NO_RUNNER, conclusion: "skipped" }, []).needed, false);
});

test("no fallback when the job had a runner and was cancelled while running (a person or a timeout)", () => {
  assert.equal(decide({ ...NO_RUNNER, steps: [{ name: "Set up job" }], runner_id: 1000000874, runner_name: "GitHub Actions 1000000874" }, []).needed, false);
  // Even with the annotation, a job that ran steps is not a runner allocation failure.
  assert.equal(decide({ ...NO_RUNNER, steps: [{ name: "Set up job" }] }, NOT_ACQUIRED_ANNOTATIONS).needed, false);
  assert.equal(decide({ ...NO_RUNNER, runner_name: "GitHub Actions 1" }, NOT_ACQUIRED_ANNOTATIONS).needed, false);
});

test("no fallback when the job was cancelled before starting for any other reason", () => {
  assert.equal(decide(NO_RUNNER, []).needed, false);
  assert.equal(decide(NO_RUNNER, [{ message: "The operation was canceled." }]).needed, false);
});

test("no fallback while the GitHub job hasn't finished", () => {
  assert.equal(decide({ ...NO_RUNNER, status: "queued", conclusion: null }, NOT_ACQUIRED_ANNOTATIONS).needed, false);
});

test("the GitHub job is found by its name inside the reusable workflow, and must be unique", () => {
  const jobs = [
    { name: "Build / Desktop (Temufy-Setup-macOS-arm64.dmg)" },
    { name: "Build / Desktop (Temufy-Setup-macOS-x64.dmg)" },
    { name: "Build / iOS (Temufy.ipa)" },
  ];
  assert.equal(findJob(jobs, "Desktop (Temufy-Setup-macOS-arm64.dmg)"), jobs[0]);
  assert.equal(findJob(jobs, "iOS (Temufy.ipa)"), jobs[2]);
  assert.throws(() => findJob(jobs, "Android (Temufy.apk)"), /found 0/);
  assert.throws(() => findJob([...jobs, { name: "Other / iOS (Temufy.ipa)" }], "iOS (Temufy.ipa)"), /found 2/);
});

test("check reads this run attempt's jobs (all pages) and the job's annotations", async () => {
  const calls = [];
  const filler = Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, name: `Build / other ${i}`, conclusion: "success" }));
  const api = async (path) => {
    calls.push(path);
    if (path.includes("/jobs?") && path.endsWith("page=1")) return { jobs: filler };
    if (path.includes("/jobs?")) return { jobs: [NO_RUNNER] };
    return NOT_ACQUIRED_ANNOTATIONS;
  };
  const result = await check({ name: "iOS (Temufy.ipa)", token: "t", repository: "SergioDPal/ipa-builder", runId: "9", attempt: "2", api });
  assert.equal(result.needed, true);
  assert.deepEqual(calls, [
    "/repos/SergioDPal/ipa-builder/actions/runs/9/attempts/2/jobs?per_page=100&page=1",
    "/repos/SergioDPal/ipa-builder/actions/runs/9/attempts/2/jobs?per_page=100&page=2",
    "/repos/SergioDPal/ipa-builder/check-runs/1/annotations?per_page=100",
  ]);
  assert.ok(NOT_ACQUIRED_ANNOTATIONS[0].message.includes(NOT_ACQUIRED));
});

// ---- provenance.mjs: Codemagic's files are used only if they are exactly this run's build. ----

const TEMUFY = "4a99b1658f91017b149faa630883118c02020d18";
const BUILDER = "afa52f42195924dc5c6bc8120843b1cf8b5ed6c0";
const IDENTITY = { temufySha: TEMUFY, builderSha: BUILDER, buildNumber: "14" };
const EXPECT = ["Temufy.ipa", "Temufy-icon.png", "ios-info.json"];

async function codemagicOutput(t, files = { "Temufy.ipa": "ipa", "Temufy-icon.png": "png", "ios-info.json": "{}" }, identity = IDENTITY) {
  const dir = await temp(t);
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  const provenance = await makeProvenance({ ...identity, files: Object.keys(files).map((name) => join(dir, name)) });
  await writeFile(join(dir, PROVENANCE_FILE), JSON.stringify(provenance));
  return { dir, provenance };
}

test("matching provenance verifies", async (t) => {
  const { dir, provenance } = await codemagicOutput(t);
  assert.equal(provenance.files["Temufy.ipa"], await sha256(join(dir, "Temufy.ipa")));
  assert.deepEqual(await verifyProvenance(provenance, { dir, ...IDENTITY, expect: EXPECT }), []);
});

test("a build of another Temufy commit, another ipa-builder commit or another build number is refused", async (t) => {
  const { dir, provenance } = await codemagicOutput(t);
  const other = "0".repeat(40);
  assert.match((await verifyProvenance(provenance, { dir, ...IDENTITY, temufySha: other, expect: EXPECT })).join(), /built from Temufy/);
  assert.match((await verifyProvenance(provenance, { dir, ...IDENTITY, builderSha: other, expect: EXPECT })).join(), /built by ipa-builder/);
  assert.match((await verifyProvenance(provenance, { dir, ...IDENTITY, buildNumber: "15", expect: EXPECT })).join(), /built as build 14, not 15/);
});

test("a changed, missing or extra file is refused", async (t) => {
  const { dir, provenance } = await codemagicOutput(t);
  await writeFile(join(dir, "Temufy.ipa"), "tampered");
  assert.deepEqual(await verifyProvenance(provenance, { dir, ...IDENTITY, expect: EXPECT }), ["Temufy.ipa doesn't match its recorded hash"]);

  const missing = await codemagicOutput(t, { "Temufy.ipa": "ipa", "ios-info.json": "{}" });
  assert.deepEqual(await verifyProvenance(missing.provenance, { dir: missing.dir, ...IDENTITY, expect: EXPECT }), [
    "Temufy-icon.png isn't in the provenance",
    "Temufy-icon.png wasn't downloaded",
  ]);

  const extra = await codemagicOutput(t);
  await writeFile(join(extra.dir, "surprise.sh"), "echo");
  assert.deepEqual(await verifyProvenance(extra.provenance, { dir: extra.dir, ...IDENTITY, expect: EXPECT }), ["unexpected file surprise.sh"]);
});

test("provenance can't be written or checked with a malformed identity", async (t) => {
  await assert.rejects(codemagicOutput(t, undefined, { ...IDENTITY, temufySha: "4a99b16" }), /isn't a full SHA/);
  await assert.rejects(codemagicOutput(t, undefined, { ...IDENTITY, buildNumber: "0" }), /positive whole number/);
  const { dir, provenance } = await codemagicOutput(t);
  assert.match((await verifyProvenance(provenance, { dir, ...IDENTITY, builderSha: "", expect: EXPECT })).join(), /this run's/);
});

// ---- codemagic.mjs: the API calls, waiting and downloading. ----

const BUILD_ID = "60a0b1c2d3e4f56789abcdef";
const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

test("a build is started with the workflow, branch and this run's variables, and only the token header", async () => {
  const requests = [];
  const api = client({ token: "secret-token", fetchImpl: async (url, init) => { requests.push({ url, init }); return json(202, { data: { id: BUILD_ID } }); } });
  const id = await api.start({ appId: "app1", workflow: "temufy-ios", branch: "main", variables: { TEMUFY_SHA: TEMUFY, BUILD_NUMBER: "14" } });
  assert.equal(id, BUILD_ID);
  assert.equal(requests[0].url, "https://api.codemagic.io/api/v3/apps/app1/builds");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers["x-auth-token"], "secret-token");
  assert.deepEqual(JSON.parse(requests[0].init.body), { workflow_id: "temufy-ios", branch: "main", environment: { variables: { TEMUFY_SHA: TEMUFY, BUILD_NUMBER: "14" } } });
});

test("API errors and a missing token fail clearly", async () => {
  assert.throws(() => client({ token: "" }), /CODEMAGIC_API_TOKEN/);
  const api = client({ token: "t", fetchImpl: async () => json(402, { message: "no free build time left" }) });
  await assert.rejects(api.start({ appId: "a", workflow: "w", branch: "main", variables: {} }), /HTTP 402.*no free build time/);
  const bad = client({ token: "t", fetchImpl: async () => json(202, { data: {} }) });
  await assert.rejects(bad.start({ appId: "a", workflow: "w", branch: "main", variables: {} }), /didn't return a build id/);
});

test("waiting returns the finished build and fails on any other end state", async () => {
  const sequence = (statuses) => {
    const queue = [...statuses];
    return { get: async () => ({ id: BUILD_ID, status: queue.shift() }), cancel: async () => {} };
  };
  const options = { timeoutMs: 60_000, sleep: async () => {}, log: () => {} };
  assert.equal((await waitForBuild(sequence(["queued", "building", "finished"]), BUILD_ID, options)).status, "finished");
  for (const end of ["failed", "canceled", "timeout", "skipped"]) {
    await assert.rejects(waitForBuild(sequence(["building", end]), BUILD_ID, options), new RegExp(`ended as ${end}`));
  }
});

test("a build that runs too long is cancelled", async () => {
  let cancelled = false;
  let clock = 0;
  const api = { get: async () => ({ id: BUILD_ID, status: "building" }), cancel: async () => { cancelled = true; } };
  await assert.rejects(waitForBuild(api, BUILD_ID, { timeoutMs: 1000, sleep: async (ms) => { clock += ms; }, now: () => clock, intervalMs: 600, log: () => {} }), /didn't finish in time/);
  assert.equal(cancelled, true);
});

test("artifacts are downloaded through their own URLs without the API token, sizes checked", async (t) => {
  const out = await temp(t);
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(url.endsWith("ipa") ? "ipa!" : "{}").buffer };
  };
  const build = {
    id: BUILD_ID,
    artifacts: [
      { name: "Temufy.ipa", size_in_bytes: 4, short_lived_download_url: "https://storage.example/x/Temufy.ipa" },
      { name: "ios-info.json", size_in_bytes: 2, short_lived_download_url: "https://storage.example/x/ios-info.json" },
    ],
  };
  assert.deepEqual(await downloadArtifacts(build, out, { fetchImpl, log: () => {} }), ["Temufy.ipa", "ios-info.json"]);
  assert.deepEqual((await readdir(out)).sort(), ["Temufy.ipa", "ios-info.json"]);
  assert.equal(await readFile(join(out, "Temufy.ipa"), "utf8"), "ipa!");
  assert.ok(requests.every(({ init }) => init === undefined), "no headers, so no token, go to the download host");
});

test("unsafe artifact names, plain-http URLs, wrong sizes and empty builds are refused", async (t) => {
  const out = await temp(t);
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(3) });
  const attempt = (artifacts) => downloadArtifacts({ id: BUILD_ID, artifacts }, out, { fetchImpl, log: () => {} });
  await assert.rejects(attempt([{ name: "../evil", short_lived_download_url: "https://x/y" }]), /unexpected artifact name/);
  await assert.rejects(attempt([{ name: "a.ipa", short_lived_download_url: "http://x/y" }]), /no https download URL/);
  await assert.rejects(attempt([{ name: "a.ipa", size_in_bytes: 9, short_lived_download_url: "https://x/y" }]), /3 bytes, Codemagic listed 9/);
  await assert.rejects(attempt([{ name: "a.ipa", short_lived_download_url: "https://x/1" }, { name: "a.ipa", short_lived_download_url: "https://x/2" }]), /two artifacts/);
  await assert.rejects(attempt([]), /no artifacts/);
});

// ---- release-build.yml wiring: the fallbacks replace exactly the GitHub jobs they're named after. ----

test("each Codemagic fallback checks a real GitHub job, stays off when cancelled or not allowed, and uploads that job's artifact", async () => {
  const { dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const workflow = await readFile(join(root, ".github", "workflows", "release-build.yml"), "utf8");
  const codemagic = await readFile(join(root, "codemagic.yaml"), "utf8");
  const jobs = Object.fromEntries(workflow.split(/\n(?=  [a-z0-9-]+:\n)/).slice(1).map((block) => [block.match(/^  ([a-z0-9-]+):/)[1], block]));
  const files = [...workflow.matchAll(/^\s+file: (Temufy-Setup-\S+)$/gm)].map((m) => m[1]);
  const githubJobNames = ["iOS (Temufy.ipa)", ...files.map((file) => `Desktop (${file})`)];
  assert.match(jobs.ios, /\n    name: iOS \(Temufy\.ipa\)\n/);
  assert.match(jobs.desktop, /\n    name: Desktop \(\$\{\{ matrix\.file \}\}\)\n/);

  const expected = {
    "ios-codemagic": { needs: "ios", job: "iOS (Temufy.ipa)", workflow: "temufy-ios", artifacts: ["release-ios", "meta-ios"] },
    "desktop-arm64-codemagic": { needs: "desktop", job: "Desktop (Temufy-Setup-macOS-arm64.dmg)", workflow: "temufy-setup-macos-arm64", artifacts: ["release-Temufy-Setup-macOS-arm64.dmg"] },
  };
  for (const [name, want] of Object.entries(expected)) {
    const block = jobs[name];
    assert.ok(block, name);
    const condition = block.match(/\n    if: (.+)\n/)[1];
    assert.match(condition, /^\$\{\{ !cancelled\(\) && inputs\.codemagic && needs\./, `${name} never runs in a cancelled run or without the opt-in`);
    assert.match(block, new RegExp(`needs: \\[resolve, ${want.needs}\\]`));
    const checked = block.match(/runner-check\.mjs --job "([^"]+)"/)[1];
    assert.equal(checked, want.job);
    assert.ok(githubJobNames.includes(checked), `${checked} is a GitHub job`);
    assert.match(block, new RegExp(`--workflow ${want.workflow} `));
    assert.match(codemagic, new RegExp(`\\n  ${want.workflow}:\\n`), `${want.workflow} exists in codemagic.yaml`);
    assert.deepEqual([...block.matchAll(/\n          name: (\S+)\n/g)].map((m) => m[1]), want.artifacts);
    for (const step of block.split("\n      - ").slice(1).filter((s) => !s.startsWith("uses: actions/checkout") && !s.startsWith("uses: actions/setup-node") && !s.startsWith("name: Check GitHub"))) {
      assert.match(step, /\n        if: (cancelled\(\) && )?steps\.check\.outputs\.needed == 'true'\n/, `every Codemagic step of ${name} waits for runner-check`);
    }
    assert.match(block, /permissions:\n      contents: read\n      actions: read\n      checks: read\n/);
  }
  assert.ok(workflow.includes('name: release-${{ matrix.file }}'), "the GitHub desktop artifacts are named release-<file>");
});
