import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { makeStamp, verifyStamps } from "./stamp.mjs";

const SHA = "6fb7c865ff0a4761dd04862bcaed90cec9c4d083";
const NEWER = "1111111111111111111111111111111111111111";
const RUN = { runId: "46863113300", attempt: "1", temufySha: SHA, buildNumber: "17" };

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "stamp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A run's downloads: assets/ (merged release-* artifacts) and meta/ (meta-ios), plus one stamp per
// artifact, built as the given run attempt would have.
async function assembled(t, { builds = {}, extraFiles = {} } = {}) {
  const root = await temp(t);
  const assets = join(root, "assets");
  const meta = join(root, "meta");
  await mkdir(assets);
  await mkdir(meta);
  const artifacts = {
    "release-ios": { dir: assets, files: { "Hamstr.ipa": "ipa", "Hamstr-icon.png": "png" } },
    "meta-ios": { dir: meta, files: { "ios-info.json": "{}" } },
    "release-android": { dir: assets, files: { "Hamstr.apk": "apk" } },
    "release-Hamstr-Music-Windows.exe": { dir: assets, files: { "Hamstr-Music-Windows.exe": "exe" } },
  };
  const stamps = [];
  for (const [artifact, { dir, files }] of Object.entries(artifacts)) {
    const as = { ...RUN, ...(builds[artifact] ?? {}) };
    if (as.skip) continue;
    const paths = [];
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(dir, name), as.content ?? content);
      paths.push(join(dir, name));
    }
    const stamp = await makeStamp({ ...as, artifact, files: paths });
    if (as.replacedBy !== undefined) await writeFile(paths[0], as.replacedBy);
    if (!as.noStamp) stamps.push(stamp);
  }
  for (const [name, content] of Object.entries(extraFiles)) await writeFile(join(assets, name), content);
  return { stamps, dirs: [assets, meta] };
}

test("a release built entirely in this attempt verifies", async (t) => {
  const { stamps, dirs } = await assembled(t);
  assert.deepEqual(await verifyStamps(stamps, dirs, RUN), []);
});

test("re-running only some jobs: files from an earlier attempt are refused", async (t) => {
  // Attempt 2 re-ran the failed Windows job only; everything else is still from attempt 1.
  const { stamps, dirs } = await assembled(t, { builds: Object.fromEntries(["release-ios", "meta-ios", "release-android"].map((a) => [a, { attempt: "1" }])) });
  const problems = await verifyStamps(stamps, dirs, { ...RUN, attempt: "2" });
  assert.deepEqual(problems.filter((p) => p.includes("from attempt 1")).length, 4);
  assert.match(problems.join("\n"), /never re-run; start a new run/);
});

test("re-running only the publish job is refused too", async (t) => {
  const { stamps, dirs } = await assembled(t);
  assert.equal((await verifyStamps(stamps, dirs, { ...RUN, attempt: "2" })).length, 4);
});

test("a build of another Hamstr commit (main moved) or another build number is refused", async (t) => {
  const { stamps, dirs } = await assembled(t, { builds: { "release-android": { temufySha: NEWER }, "release-ios": { buildNumber: "16" } } });
  const problems = (await verifyStamps(stamps, dirs, RUN)).join("\n");
  assert.match(problems, /release-android was built from Hamstr 1111/);
  assert.match(problems, /release-ios was built as build 16, not 17/);
});

test("an older upload of the same name doesn't pass for the stamped file", async (t) => {
  const { stamps, dirs } = await assembled(t, { builds: { "release-Hamstr-Music-Windows.exe": { replacedBy: "exe from attempt 1" } } });
  assert.deepEqual(await verifyStamps(stamps, dirs, RUN), ["Hamstr-Music-Windows.exe isn't the file release-Hamstr-Music-Windows.exe stamped (an older upload?)"]);
});

test("a file with no stamp, a stamp of another run, or a doubled stamp is refused", async (t) => {
  const noStamp = await assembled(t, { builds: { "release-android": { noStamp: true } }, extraFiles: { "source.json": "{}" } });
  assert.deepEqual(await verifyStamps(noStamp.stamps, noStamp.dirs, RUN), ["Hamstr.apk has no stamp from this run", "source.json has no stamp from this run"]);

  const otherRun = await assembled(t, { builds: { "meta-ios": { runId: "1" } } });
  assert.match((await verifyStamps(otherRun.stamps, otherRun.dirs, RUN)).join(), /stamp meta-ios is from run 1/);

  const doubled = await assembled(t);
  const problems = await verifyStamps([...doubled.stamps, doubled.stamps[0]], doubled.dirs, RUN);
  assert.match(problems.join("\n"), /stamp release-ios appears twice/);
  assert.match(problems.join("\n"), /Hamstr.ipa is claimed by both/);
});

test("missing files are left to publish.mjs (refuses) and the dry run (reports)", async (t) => {
  const { stamps, dirs } = await assembled(t, { builds: { "release-android": { skip: true } } });
  assert.deepEqual(await verifyStamps(stamps, dirs, RUN), []);
});

test("the same file name in two download folders is refused", async (t) => {
  const { stamps, dirs } = await assembled(t);
  await writeFile(join(dirs[1], "Hamstr.ipa"), "ipa");
  assert.deepEqual(await verifyStamps(stamps, dirs, RUN), ["Hamstr.ipa was downloaded twice"]);
});

test("stamps can't be written or checked without a complete identity", async (t) => {
  const dir = await temp(t);
  await writeFile(join(dir, "a"), "a");
  await assert.rejects(makeStamp({ ...RUN, attempt: "", artifact: "release-x", files: [join(dir, "a")] }), /run attempt/);
  await assert.rejects(makeStamp({ ...RUN, artifact: "../x", files: [join(dir, "a")] }), /artifact name/);
  assert.match((await verifyStamps([], [dir], { ...RUN, temufySha: "abc" })).join(), /this run's the Hamstr commit/);
});
