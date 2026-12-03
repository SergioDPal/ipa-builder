import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { client, CodemagicError, downloadArtifacts, tryCancel, waitForBuild } from "./codemagic.mjs";
import { makeProvenance, PROVENANCE_FILE, sha256, verifyProvenance } from "./provenance.mjs";
import { check, decide, findJob, NOT_ACQUIRED, waitForDecision } from "./runner-check.mjs";

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// ---- runner-check.mjs: the fallback only replaces a job GitHub never gave a runner. ----

// What the Actions API returned for the iOS job in runs 46651698248 and 46720516918.
const NO_RUNNER = Object.freeze({ id: 1, name: "Build / iOS (Hamstr.ipa)", status: "completed", conclusion: "cancelled", steps: [], runner_id: null, runner_name: "" });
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
    { name: "Build / Desktop (Hamstr-Music-macOS-arm64.dmg)" },
    { name: "Build / Desktop (Hamstr-Music-macOS-x64.dmg)" },
    { name: "Build / iOS (Hamstr.ipa)" },
  ];
  assert.equal(findJob(jobs, "Desktop (Hamstr-Music-macOS-arm64.dmg)"), jobs[0]);
  assert.equal(findJob(jobs, "iOS (Hamstr.ipa)"), jobs[2]);
  assert.throws(() => findJob(jobs, "Android (Hamstr.apk)"), /found 0/);
  assert.throws(() => findJob([...jobs, { name: "Other / iOS (Hamstr.ipa)" }], "iOS (Hamstr.ipa)"), /found 2/);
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
  const result = await check({ name: "iOS (Hamstr.ipa)", token: "t", repository: "SergioDPal/ipa-builder", runId: "9", attempt: "2", api });
  assert.equal(result.needed, true);
  assert.deepEqual(calls, [
    "/repos/SergioDPal/ipa-builder/actions/runs/9/attempts/2/jobs?per_page=100&page=1",
    "/repos/SergioDPal/ipa-builder/actions/runs/9/attempts/2/jobs?per_page=100&page=2",
    "/repos/SergioDPal/ipa-builder/check-runs/1/annotations?per_page=100",
  ]);
  assert.ok(NOT_ACQUIRED_ANNOTATIONS[0].message.includes(NOT_ACQUIRED));
});

const QUEUED = { ...NO_RUNNER, status: "queued", conclusion: null };
const ARM_NAME = "Desktop (Hamstr-Music-macOS-arm64.dmg)";

function fakeRunnerTimeline(jobAt, annotationsAt = () => []) {
  let elapsed = 0;
  let polls = 0;
  const wait = () => waitForDecision({
    name: ARM_NAME, token: "fake", repository: "SergioDPal/ipa-builder", runId: "9", attempt: "1",
    api: async (path) => {
      if (!path.includes("/jobs?")) return annotationsAt(elapsed);
      polls++;
      return { jobs: [{ ...jobAt(elapsed), name: `Build / ${ARM_NAME}` }] };
    },
  }, { now: () => elapsed, pause: async (delay) => { elapsed += delay; } });
  return { wait, elapsed: () => elapsed, polls: () => polls };
}

test("the Apple Silicon check waits through the early queued result and the delayed annotation", async () => {
  const cancellation = 15 * 60_000;
  const annotationVisible = 16.5 * 60_000;
  const timeline = fakeRunnerTimeline(
    (time) => time < cancellation ? QUEUED : NO_RUNNER,
    (time) => time < annotationVisible ? [] : NOT_ACQUIRED_ANNOTATIONS,
  );
  assert.equal((await timeline.wait()).needed, true);
  assert.equal(timeline.elapsed(), annotationVisible);
});

test("the check waits no more than 17 minutes and does not infer a missing runner", async () => {
  for (const job of [QUEUED, NO_RUNNER]) {
    const timeline = fakeRunnerTimeline(() => job);
    const result = await timeline.wait();
    assert.equal(timeline.elapsed(), 17 * 60_000);
    assert.equal(result.needed, false);
    assert.match(result.reason, /waited up to 17 minutes/);
  }
  const boundary = fakeRunnerTimeline(() => NO_RUNNER, (time) => time < 17 * 60_000 ? [] : NOT_ACQUIRED_ANNOTATIONS);
  assert.equal((await boundary.wait()).needed, true);
  assert.equal(boundary.elapsed(), 17 * 60_000);
});

test("the check stops promptly once GitHub has a runner or the build genuinely fails", async () => {
  for (const job of [
    { ...QUEUED, status: "in_progress", runner_id: 44 },
    { ...NO_RUNNER, conclusion: "failure", steps: [{}] },
    { ...NO_RUNNER, runner_id: 44 },
    { ...NO_RUNNER, conclusion: "success" },
  ]) {
    const timeline = fakeRunnerTimeline((time) => time === 0 ? QUEUED : job, () => NOT_ACQUIRED_ANNOTATIONS);
    assert.equal((await timeline.wait()).needed, false);
    assert.equal(timeline.polls(), 2);
    assert.equal(timeline.elapsed(), 15_000);
  }
});

// ---- provenance.mjs: Codemagic's files are used only if they are exactly this run's build. ----

const TEMUFY = "4a99b1658f91017b149faa630883118c02020d18";
const BUILDER = "afa52f42195924dc5c6bc8120843b1cf8b5ed6c0";
const IDENTITY = { temufySha: TEMUFY, builderSha: BUILDER, buildNumber: "14" };
const EXPECT = ["Hamstr.ipa", "Hamstr-icon.png", "ios-info.json"];

async function codemagicOutput(t, files = { "Hamstr.ipa": "ipa", "Hamstr-icon.png": "png", "ios-info.json": "{}" }, identity = IDENTITY) {
  const dir = await temp(t);
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  const provenance = await makeProvenance({ ...identity, files: Object.keys(files).map((name) => join(dir, name)) });
  await writeFile(join(dir, PROVENANCE_FILE), JSON.stringify(provenance));
  return { dir, provenance };
}

test("matching provenance verifies", async (t) => {
  const { dir, provenance } = await codemagicOutput(t);
  assert.equal(provenance.files["Hamstr.ipa"], await sha256(join(dir, "Hamstr.ipa")));
  assert.deepEqual(await verifyProvenance(provenance, { dir, ...IDENTITY, expect: EXPECT }), []);
});

test("a build of another Hamstr commit, another ipa-builder commit or another build number is refused", async (t) => {
  const { dir, provenance } = await codemagicOutput(t);
  const other = "0".repeat(40);
  assert.match((await verifyProvenance(provenance, { dir, ...IDENTITY, temufySha: other, expect: EXPECT })).join(), /built from Hamstr/);
  assert.match((await verifyProvenance(provenance, { dir, ...IDENTITY, builderSha: other, expect: EXPECT })).join(), /built by ipa-builder/);
  assert.match((await verifyProvenance(provenance, { dir, ...IDENTITY, buildNumber: "15", expect: EXPECT })).join(), /built as build 14, not 15/);
});

test("a changed, missing or extra file is refused", async (t) => {
  const { dir, provenance } = await codemagicOutput(t);
  await writeFile(join(dir, "Hamstr.ipa"), "tampered");
  assert.deepEqual(await verifyProvenance(provenance, { dir, ...IDENTITY, expect: EXPECT }), ["Hamstr.ipa doesn't match its recorded hash"]);

  const missing = await codemagicOutput(t, { "Hamstr.ipa": "ipa", "ios-info.json": "{}" });
  assert.deepEqual(await verifyProvenance(missing.provenance, { dir: missing.dir, ...IDENTITY, expect: EXPECT }), [
    "Hamstr-icon.png isn't in the provenance",
    "Hamstr-icon.png wasn't downloaded",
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
  assert.equal(requests[0].url, "https://codemagic.io/api/v3/apps/app1/builds");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers["x-auth-token"], "secret-token");
  assert.deepEqual(JSON.parse(requests[0].init.body), { workflow_id: "temufy-ios", branch: "main", environment: { variables: { TEMUFY_SHA: TEMUFY, BUILD_NUMBER: "14" } } });
});

test("API errors and a missing token fail clearly", async () => {
  assert.throws(() => client({ token: "" }), /CODEMAGIC_API_TOKEN/);
  const api = client({ token: "t", fetchImpl: async () => json(402, { message: "no free build time left" }) });
  await assert.rejects(api.start({ appId: "a", workflow: "w", branch: "main", variables: {} }), /Codemagic: starting a build: HTTP 402$/);
  const bad = client({ token: "t", fetchImpl: async () => json(202, { data: { id: "<script>evil</script>" } }) });
  const error = await bad.start({ appId: "a", workflow: "w", branch: "main", variables: {} }).catch((e) => e);
  assert.match(error.message, /no valid build id/);
  assert.ok(!error.message.includes("evil"), "a malformed id isn't echoed");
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
      { name: "Hamstr.ipa", size_in_bytes: 4, short_lived_download_url: "https://storage.example/x/Hamstr.ipa" },
      { name: "ios-info.json", size_in_bytes: 2, short_lived_download_url: "https://storage.example/x/ios-info.json" },
    ],
  };
  assert.deepEqual(await downloadArtifacts(build, out, { fetchImpl, log: () => {} }), ["Hamstr.ipa", "ios-info.json"]);
  assert.deepEqual((await readdir(out)).sort(), ["Hamstr.ipa", "ios-info.json"]);
  assert.equal(await readFile(join(out, "Hamstr.ipa"), "utf8"), "ipa!");
  assert.ok(requests.every(({ init }) => init.headers === undefined && init.signal instanceof AbortSignal), "no headers, so no token, go to the download host, and each download has a time limit");
});

test("unsafe artifact names, plain-http URLs, wrong sizes and empty builds are refused", async (t) => {
  const out = await temp(t);
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(3) });
  const attempt = (artifacts) => downloadArtifacts({ id: BUILD_ID, artifacts }, out, { fetchImpl, log: () => {} });
  const named = await attempt([{ name: "../evil", short_lived_download_url: "https://x/y" }]).catch((e) => e);
  assert.match(named.message, /an artifact with an unexpected name/);
  assert.ok(!named.message.includes("evil"), "an unexpected name isn't echoed");
  await assert.rejects(attempt([{ name: "a.ipa", short_lived_download_url: "http://x/y" }]), /no https download URL/);
  await assert.rejects(attempt([{ name: "a.ipa", size_in_bytes: 9, short_lived_download_url: "https://x/y" }]), /3 bytes, Codemagic listed 9/);
  await assert.rejects(attempt([{ name: "a.ipa", short_lived_download_url: "https://x/1" }, { name: "a.ipa", short_lived_download_url: "https://x/2" }]), /two artifacts/);
  await assert.rejects(attempt([]), /no artifacts/);
});

// ---- codemagic.mjs: timeouts, retries and cancelling a build nobody is watching. ----

const quiet = { sleep: async () => {}, log: () => {} };
const transient = (message = "Codemagic GET: HTTP 503") => new CodemagicError(message, { transient: true });

function scriptedApi(script, { cancel = async () => {} } = {}) {
  const calls = { get: 0, cancel: 0 };
  return {
    calls,
    get: async () => {
      const next = script[calls.get++];
      if (next instanceof Error) throw next;
      return { id: BUILD_ID, status: next };
    },
    cancel: async (...args) => { calls.cancel++; return cancel(...args); },
  };
}

test("transient status-read failures are retried and the build is still followed to the end", async () => {
  const api = scriptedApi(["queued", transient(), transient("Codemagic GET: no answer within 30 s"), "building", "finished"]);
  const pauses = [];
  const build = await waitForBuild(api, BUILD_ID, { timeoutMs: 3_600_000, sleep: async (ms) => { pauses.push(ms); }, log: () => {} });
  assert.equal(build.status, "finished");
  assert.equal(api.calls.cancel, 0, "a build that finished is never cancelled");
  assert.deepEqual(pauses, [30_000, 5_000, 10_000, 30_000], "growing pauses after failures, the normal interval otherwise");
});

test("when status reads keep failing, watching stops and the build is cancelled", async () => {
  const api = scriptedApi(["building", transient(), transient(), transient()]);
  await assert.rejects(waitForBuild(api, BUILD_ID, { timeoutMs: 3_600_000, maxFailures: 3, ...quiet }),
    /stopped watching Codemagic build \w+ after 3 failed status check\(s\).*cancelled Codemagic build/);
  assert.equal(api.calls.cancel, 1);
});

test("a non-transient status error (for example 401) stops at once and cancels", async () => {
  const api = scriptedApi([new CodemagicError("Codemagic GET: HTTP 401", { transient: false })]);
  await assert.rejects(waitForBuild(api, BUILD_ID, { timeoutMs: 3_600_000, ...quiet }), /after 1 failed status check.*HTTP 401.*cancelled Codemagic build/);
  assert.equal(api.calls.cancel, 1);
});

test("a failed cancel is reported as failed, not as cancelled", async () => {
  let clock = 0;
  const api = scriptedApi(Array(10).fill("building"), { cancel: async () => { throw transient("Codemagic POST: network error"); } });
  await assert.rejects(waitForBuild(api, BUILD_ID, { timeoutMs: 1000, intervalMs: 600, sleep: async (ms) => { clock += ms; }, now: () => clock, log: () => {} }),
    (error) => /didn't finish in time/.test(error.message) && /could not cancel Codemagic build .*cancel it in Codemagic/.test(error.message) && !/; cancelled/.test(error.message));
  assert.equal(await tryCancel({ cancel: async () => {} }, BUILD_ID), `cancelled Codemagic build ${BUILD_ID}`);
});

test("starting a build is never retried, even after a network error or a 5xx", async () => {
  for (const failure of [async () => { throw new TypeError("fetch failed"); }, async () => json(503, { message: "unavailable" })]) {
    let posts = 0;
    const api = client({ token: "secret-token", fetchImpl: async (...args) => { posts++; return failure(...args); } });
    await assert.rejects(api.start({ appId: "a", workflow: "w", branch: "main", variables: {} }), /a build may have started anyway/);
    assert.equal(posts, 1);
  }
});

test("requests time out instead of hanging, and errors never contain the token", async () => {
  const hang = async (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const api = client({ token: "secret-token", fetchImpl: hang, timeoutMs: 20 });
  // AbortSignal.timeout doesn't keep Node running by itself; a real run has other work pending.
  const keepAlive = setInterval(() => {}, 5);
  const error = await api.get(BUILD_ID).catch((e) => e).finally(() => clearInterval(keepAlive));
  assert.match(error.message, /no answer within 0.02 s/);
  assert.equal(error.transient, true);
  assert.ok(!error.message.includes("secret-token"));
});

test("downloads are retried a bounded number of times, and errors never contain the signed URL", async (t) => {
  const out = await temp(t);
  const url = "https://storage.example/x/Hamstr.ipa?X-Signature=very-secret";
  const build = { id: BUILD_ID, artifacts: [{ name: "Hamstr.ipa", size_in_bytes: 4, short_lived_download_url: url }] };
  let tries = 0;
  const flaky = async () => (++tries < 3 ? { ok: false, status: 502 } : { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("ipa!").buffer });
  await downloadArtifacts(build, out, { fetchImpl: flaky, ...quiet });
  assert.equal(tries, 3);

  tries = 0;
  const broken = async () => { tries++; throw new TypeError(`fetch failed for ${url}`); };
  const error = await downloadArtifacts(build, out, { fetchImpl: broken, ...quiet }).catch((e) => e);
  assert.equal(tries, 3, "three attempts, then give up");
  assert.match(error.message, /downloading Hamstr.ipa: network error/);
  assert.ok(!error.message.includes("X-Signature") && !error.message.includes("storage.example"));

  tries = 0;
  const forbidden = async () => { tries++; return { ok: false, status: 403 }; };
  await assert.rejects(downloadArtifacts(build, out, { fetchImpl: forbidden, ...quiet }), /HTTP 403/);
  assert.equal(tries, 1, "a 403 isn't transient: no retry");
});

// ---- codemagic.mjs: what Codemagic sends is never echoed, and odd answers aren't trusted. ----

test("API error bodies are never put in messages, only the operation and HTTP status", async () => {
  const leaky = { message: "token secret-token leaked", url: "https://storage.example/x?X-Signature=very-secret" };
  for (const status of [400, 401, 403, 404, 409, 429, 500, 503]) {
    const api = client({ token: "secret-token", fetchImpl: async () => json(status, leaky) });
    for (const call of [() => api.get(BUILD_ID), () => api.cancel(BUILD_ID), () => api.start({ appId: "a", workflow: "w", branch: "main", variables: {} })]) {
      const error = await call().catch((e) => e);
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      for (const secret of ["secret-token", "X-Signature", "storage.example", "leaked"]) assert.ok(!error.message.includes(secret), `${status}: ${error.message}`);
      assert.equal(error.transient, status === 429 || status >= 500);
    }
  }
});

test("a status answer that isn't a build is a failed status check, not a build state", async () => {
  for (const body of [{}, { data: null }, { data: "building" }, { data: { status: 7 } }, { data: { id: BUILD_ID } }]) {
    const api = client({ token: "t", fetchImpl: async () => json(200, body) });
    const error = await api.get(BUILD_ID).catch((e) => e);
    assert.ok(error instanceof CodemagicError, JSON.stringify(body));
    assert.equal(error.transient, true);
    assert.match(error.message, /wasn't a build$/);
  }
});

test("unknown statuses and malformed answers count as failed checks: no reset, cancel when watching stops", async () => {
  // Alternating oddities never reset the counter: after maxFailures in a row watching stops.
  const odd = [new CodemagicError("Codemagic: status of build x: the answer wasn't a build", { transient: true }), "exploded", "Building", "exploded"];
  const api = scriptedApi(odd);
  const error = await waitForBuild(api, BUILD_ID, { timeoutMs: 3_600_000, maxFailures: 4, ...quiet }).catch((e) => e);
  assert.match(error.message, /after 4 failed status check\(s\): Codemagic: status of build \w+: not a known build status; cancelled Codemagic build/);
  assert.ok(!error.message.includes("exploded") && !error.message.includes("Building"), "the unknown value isn't echoed");
  assert.equal(api.calls.cancel, 1);

  // An unknown status in between doesn't end the build: it's retried and the build still finishes.
  const recovers = scriptedApi(["building", "mystery", "finished"]);
  assert.equal((await waitForBuild(recovers, BUILD_ID, { timeoutMs: 3_600_000, ...quiet })).status, "finished");
  assert.equal(recovers.calls.cancel, 0);
});

test("builds Codemagic reports as ended are never cancelled", async () => {
  for (const ended of ["failed", "canceled", "timeout", "skipped"]) {
    const api = scriptedApi(["building", ended]);
    await assert.rejects(waitForBuild(api, BUILD_ID, { timeoutMs: 3_600_000, ...quiet }), new RegExp(`ended as ${ended}`));
    assert.equal(api.calls.cancel, 0, ended);
  }
});

test("nothing runs past the deadline: pauses and requests are shortened, no request starts after it", async () => {
  let clock = 0;
  const gets = [];
  const pauses = [];
  const api = {
    calls: { cancel: 0 },
    get: async (id, { limitMs }) => { gets.push({ at: clock, limitMs }); clock += 1_000; return { id, status: "building" }; },
    cancel: async () => { api.calls.cancel++; },
  };
  const error = await waitForBuild(api, BUILD_ID, {
    timeoutMs: 70_000, intervalMs: 30_000, requestTimeoutMs: 30_000,
    sleep: async (ms) => { pauses.push(ms); clock += ms; }, now: () => clock, log: () => {},
  }).catch((e) => e);
  assert.match(error.message, /didn't finish in time \(last seen building\); cancelled Codemagic build/);
  assert.ok(gets.every(({ at }) => at < 70_000), "no status request starts at or after the deadline");
  assert.ok(gets.every(({ at, limitMs }) => at + limitMs <= 70_000), "no status request may run past the deadline");
  // Polls at 0, 31 and 62 s (each takes 1 s); the last request may use only the 8 s left, and the
  // last pause only the 7 s left after it.
  assert.deepEqual(gets.map(({ at, limitMs }) => [at, limitMs]), [[0, 30_000], [31_000, 30_000], [62_000, 8_000]]);
  assert.deepEqual(pauses, [30_000, 30_000, 7_000], "the last pause ends at the deadline");
  assert.equal(clock, 70_000);
  assert.equal(api.calls.cancel, 1);
});

test("the cleanup step cancels unless Codemagic confirms the build ended, even when the status can't be read", async () => {
  const { cancelDecision } = await import("./codemagic.mjs");
  const reading = (get) => ({ get });
  assert.equal((await cancelDecision(reading(async () => { throw transient("Codemagic: status of build x: HTTP 503"); }), BUILD_ID)).cancel, true);
  assert.equal((await cancelDecision(reading(async () => ({ status: "building" })), BUILD_ID)).cancel, true);
  assert.equal((await cancelDecision(reading(async () => ({ status: "who-knows" })), BUILD_ID)).cancel, true);
  for (const ended of ["finished", "failed", "canceled", "timeout", "skipped"]) {
    assert.deepEqual(await cancelDecision(reading(async () => ({ status: ended })), BUILD_ID), { cancel: false, message: `Codemagic build ${BUILD_ID} already ${ended}: nothing to cancel.` });
  }
  const unknown = await cancelDecision(reading(async () => ({ status: "<b>who-knows</b>" })), BUILD_ID);
  assert.ok(!unknown.message.includes("who-knows"), "an unknown status isn't echoed");
});

// ---- release-build.yml wiring: the fallbacks replace exactly the GitHub jobs they're named after. ----

test("each Codemagic fallback checks a real GitHub job, stays off when cancelled or not allowed, and uploads that job's artifact", async () => {
  const { dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const workflow = await readFile(join(root, ".github", "workflows", "release-build.yml"), "utf8");
  const codemagic = await readFile(join(root, "codemagic.yaml"), "utf8");
  const jobs = Object.fromEntries(workflow.split(/\n(?=  [a-z0-9-]+:\n)/).slice(1).map((block) => [block.match(/^  ([a-z0-9-]+):/)[1], block]));
  const files = [...workflow.matchAll(/^\s+file: (Hamstr-Music-\S+)$/gm)].map((m) => m[1]);
  const githubJobNames = ["iOS (Hamstr.ipa)", ...files.map((file) => `Desktop (${file})`)];
  assert.match(jobs.ios, /\n    name: iOS \(Hamstr\.ipa\)\n/);
  assert.match(jobs.desktop, /\n    name: Desktop \(\$\{\{ matrix\.file \}\}\)\n/);

  const expected = {
    "ios-codemagic": { needs: "ios", job: "iOS (Hamstr.ipa)", workflow: "temufy-ios", artifacts: ["release-ios", "meta-ios", "stamp-ios"] },
    "desktop-arm64-codemagic": { needs: "desktop", job: "Desktop (Hamstr-Music-macOS-arm64.dmg)", workflow: "temufy-setup-macos-arm64", artifacts: ["release-Hamstr-Music-macOS-arm64.dmg", "stamp-Hamstr-Music-macOS-arm64.dmg"] },
  };
  for (const [name, want] of Object.entries(expected)) {
    const block = jobs[name];
    assert.ok(block, name);
    const condition = block.match(/\n    if: (.+)\n/)[1];
    // Exactly this: never in a cancelled run, only with the opt-in, only once the commit is
    // resolved, and never decided by the GitHub job's (or the matrix's combined) result, which
    // GitHub doesn't report reliably for a job that never started. runner-check.mjs decides.
    assert.equal(condition, "${{ !cancelled() && inputs.codemagic && needs.resolve.result == 'success' && github.run_attempt == '1' }}", name);
    assert.doesNotMatch(block, new RegExp(`needs\\.${want.needs}\\.result`), `${name} must not read needs.${want.needs}.result`);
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

  // Every job that uploads release files also stamps them (stamp.mjs write) and uploads the stamp,
  // and both places that assemble files check the stamps first.
  for (const [name, block] of Object.entries(jobs)) {
    if (!/\n          name: (release-|meta-ios)/.test(block)) continue;
    assert.match(block, /stamp\.mjs write/, `${name} stamps its files`);
    assert.match(block, /\n          name: stamp-/, `${name} uploads its stamp`);
  }
  for (const file of ["release.yml", "release-check.yml"]) {
    const caller = await readFile(join(root, ".github", "workflows", file), "utf8");
    const verify = caller.indexOf("stamp.mjs verify");
    assert.ok(verify > 0, `${file} verifies stamps`);
    assert.ok(verify < caller.indexOf("node scripts/release/source.mjs") && verify < caller.indexOf("node scripts/release/publish.mjs"), `${file} verifies before building source.json or publishing`);
    assert.match(caller, /pattern: stamp-\*/);
  }
});

// ---- unpack-codemagic.sh: Codemagic's bundled small artifacts. ----

test("Codemagic's artifacts zip is flattened next to the big files, and clashes are refused", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const script = join(dirname(fileURLToPath(import.meta.url)), "unpack-codemagic.sh");
  const zipUp = async (dir, zipName, files) => {
    const src = await temp(t);
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(src, path, ".."), { recursive: true });
      await writeFile(join(src, path), content);
    }
    const result = spawnSync("zip", ["-qr", join(dir, zipName), ...Object.keys(files).map((p) => p.split("/")[0])].filter((v, i, a) => a.indexOf(v) === i), { cwd: src });
    assert.equal(result.status, 0, String(result.stderr));
  };
  const run = (dir) => spawnSync("bash", [script, dir], { encoding: "utf8" });

  // The layout of the real ipa-builder_3_artifacts.zip from codemagic.yaml's artifacts.
  const dir = await temp(t);
  await writeFile(join(dir, "Hamstr.ipa"), "ipa");
  await zipUp(dir, "ipa-builder_3_artifacts.zip", { "out/Hamstr-icon.png": "png", "out/meta/ios-info.json": "{}", "out/build-provenance.json": "{}" });
  const ok = run(dir);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual((await readdir(dir)).sort(), ["Hamstr-icon.png", "Hamstr.ipa", "build-provenance.json", "ios-info.json"]);

  const clash = await temp(t);
  await writeFile(join(clash, "Hamstr.ipa"), "the big one");
  await zipUp(clash, "x_1_artifacts.zip", { "out/Hamstr.ipa": "another one" });
  const refused = run(clash);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /Hamstr.ipa already exists/);
  assert.equal(await readFile(join(clash, "Hamstr.ipa"), "utf8"), "the big one", "nothing overwritten");

  const twice = await temp(t);
  await zipUp(twice, "x_1_artifacts.zip", { "a/info.json": "1", "b/info.json": "2" });
  const dupes = run(twice);
  assert.notEqual(dupes.status, 0);
  assert.match(dupes.stdout, /several files named: info.json/);

  const none = await temp(t);
  await writeFile(join(none, "Hamstr-Music-macOS-arm64.dmg"), "dmg");
  assert.equal(run(none).status, 0, "nothing to unpack is fine");
});

// ---- Re-runs: refused before anything is built, in the release and the pull request check. ----

test("re-runs are refused early: a guard step first in the cheap gate jobs, and every build job skipped after attempt 1", async () => {
  const { spawnSync } = await import("node:child_process");
  const { dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const read = (file) => readFile(join(root, ".github", "workflows", file), "utf8");
  const jobsOf = (text) => Object.fromEntries(text.split(/\n(?=  [a-z0-9-]+:\n)/).slice(1).map((block) => [block.match(/^  ([a-z0-9-]+):/)[1], block]));
  const build = jobsOf(await read("release-build.yml"));
  const release = jobsOf(await read("release.yml"));
  const check = jobsOf(await read("release-check.yml"));

  // The guard is the first step, before any checkout, download or build.
  const guards = { "release-build.yml resolve": build.resolve, "release.yml authorize": release.authorize, "release.yml publish": release.publish, "release-check.yml dry-run": check["dry-run"] };
  const scripts = new Set();
  for (const [where, block] of Object.entries(guards)) {
    const firstStep = block.split("\n      - ")[1];
    assert.match(firstStep, /^name: Refuse a re-run\n/, `${where} starts with the guard`);
    scripts.add(firstStep.match(/run: \|\n([\s\S]*?)(?:\n\n|$)/)[1].replace(/^ {10}/gm, ""));
  }
  assert.equal(scripts.size, 1, "the same guard everywhere");
  const [guard] = scripts;
  const run = (attempt) => spawnSync("bash", ["-c", guard], { encoding: "utf8", env: { ...process.env, GITHUB_RUN_ATTEMPT: attempt, GITHUB_RUN_ID: "42" } });
  assert.equal(run("1").status, 0, "a first attempt passes");
  for (const attempt of ["2", "3"]) {
    const refused = run(attempt);
    assert.equal(refused.status, 1, `attempt ${attempt} is refused`);
    assert.match(refused.stdout, new RegExp(`::error::This is re-run attempt ${attempt} of run 42\\. Release builds are never re-run, in whole or in part\\. If a new build is really needed, start a new run`));
    assert.match(refused.stdout, /uses build quota/);
  }

  // A partial re-run doesn't re-run an already successful gate, so every job that builds or
  // spends quota also refuses on its own, before it gets a runner.
  for (const name of ["ios", "android", "desktop", "ios-codemagic", "desktop-arm64-codemagic"]) {
    const condition = build[name].match(/\n    if: (.+)\n/)?.[1] ?? "";
    assert.match(condition, /github\.run_attempt == '1'/, `${name} is skipped on a re-run`);
  }
  assert.match(build.android.match(/\n    if: (.+)\n/)[1], /^inputs\.android && /, "Android stays optional");
});
