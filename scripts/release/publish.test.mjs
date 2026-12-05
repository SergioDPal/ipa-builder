import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { carryOverShortcut, compareVersions, createGitHubApi, dryRun, GitHubError, publishRelease, releaseText, REQUIRED_ASSETS, runNumberOf, SHORTCUT, UnknownOutcomeError, versionOfTag } from "./publish.mjs";

const quiet = () => {};
const SHA = "0123456789abcdef0123456789abcdef01234567";

async function folder(t, files) {
  const dir = await mkdtemp(join(tmpdir(), "release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}

function complete(names = REQUIRED_ASSETS) {
  const files = Object.fromEntries(names.map((name) => [name, `contents of ${name}`]));
  if (files["Hamstr.apk.json"]) {
    const apk = Buffer.from("contents of Hamstr.apk");
    files["Hamstr.apk.json"] = JSON.stringify({
      schema: 1,
      package: "com.myhamstr.app",
      versionCode: 12,
      versionName: "1.0.2",
      apk: { name: "Hamstr.apk", size: apk.length, sha256: createHash("sha256").update(apk).digest("hex") },
    });
  }
  return files;
}

// An in-memory GitHub: releases with assets, git tags, and a log of every call in order.
function fakeGitHub({ releases = [], tags = [], fail = {} } = {}) {
  const calls = [];
  let nextId = 100;
  const state = { releases: releases.map((release) => ({ assets: [], draft: false, ...release })), tags: new Set(tags), uploads: new Map() };
  const maybeFail = (name, ...args) => {
    const failure = typeof fail[name] === "function" ? fail[name](...args) : fail[name];
    if (failure) throw failure;
  };
  const api = {
    latestRelease: async () => {
      calls.push(["latestRelease"]);
      maybeFail("latestRelease");
      const published = state.releases.filter((release) => !release.draft);
      return published.find((release) => release.latest) ?? null;
    },
    listReleases: async () => { calls.push(["listReleases"]); maybeFail("listReleases"); return state.releases.map((release) => ({ ...release })); },
    getRelease: async (id) => {
      calls.push(["getRelease", id]);
      maybeFail("getRelease");
      return { ...state.releases.find((release) => release.id === id) };
    },
    tagExists: async (tag) => { calls.push(["tagExists", tag]); return state.tags.has(tag); },
    createRelease: async (data) => {
      calls.push(["createRelease", data.tag_name, data.draft, data.make_latest]);
      maybeFail("createRelease");
      const release = { id: nextId++, ...data, assets: [] };
      state.releases.push(release);
      return release;
    },
    uploadAsset: async (id, name, data) => {
      calls.push(["uploadAsset", id, name]);
      maybeFail("uploadAsset", name);
      const release = state.releases.find((candidate) => candidate.id === id);
      const size = fail.wrongSize === name ? data.length + 1 : data.length;
      const digestData = fail.wrongDigest === name ? Buffer.from("wrong upload") : data;
      const digest = "sha256:" + createHash("sha256").update(digestData).digest("hex");
      release.assets.push({ id: nextId++, name, size, state: "uploaded", digest });
    },
    listAssets: async (id) => { calls.push(["listAssets", id]); return state.releases.find((release) => release.id === id).assets; },
    updateRelease: async (id, data) => {
      calls.push(["updateRelease", id, data.draft, data.make_latest]);
      maybeFail("updateRelease");
      for (const release of state.releases) if (data.make_latest === "true") release.latest = false;
      const release = state.releases.find((candidate) => candidate.id === id);
      Object.assign(release, { draft: data.draft, latest: data.make_latest === "true" });
      state.tags.add(release.tag_name);
      // GitHub applied the change, but the response never arrived.
      if (fail.lostUpdate) throw new GitHubError("PATCH /releases failed: socket hang up", 0);
    },
    deleteRelease: async (id) => { calls.push(["deleteRelease", id]); state.releases = state.releases.filter((release) => release.id !== id); },
    downloadAsset: async (id) => {
      calls.push(["downloadAsset", id]);
      maybeFail("downloadAsset");
      return state.uploads.get(id);
    },
  };
  return { api, calls, state };
}

const names = (calls) => calls.map(([name]) => name);
const latestTag = async (api) => (await api.latestRelease())?.tag_name ?? null;

test("publishes in order: draft, every upload, verification, then latest", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }] });
  await publishRelease({ api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet });
  assert.deepEqual(names(calls), ["listReleases", "tagExists", "createRelease", ...REQUIRED_ASSETS.map(() => "uploadAsset"), "listAssets", "listReleases", "updateRelease", "getRelease", "latestRelease"]);
  assert.deepEqual(calls.find(([name]) => name === "createRelease"), ["createRelease", "v1.0.2-2", true, "false"]);
  assert.deepEqual(calls.find(([name]) => name === "updateRelease").slice(2), [false, "true"]);
  assert.equal(await latestTag(api), "v1.0.2-2");
});

test("missing, empty or unexpected files publish nothing and make no GitHub calls", async (t) => {
  for (const files of [
    complete(REQUIRED_ASSETS.slice(1)),
    { ...complete(), "Hamstr.apk": "" },
    { ...complete(), "notes.txt": "x" },
  ]) {
    const dir = await folder(t, files);
    const { api, calls } = fakeGitHub();
    await assert.rejects(publishRelease({ api, dir, tag: "v1.0.1-1", target: "abc", name: "n", body: "b", log: quiet }), /Not publishing v1\.0\.1-1: (missing Hamstr.ipa|empty Hamstr.apk|unexpected notes.txt)/);
    assert.deepEqual(calls, []);
  }
});

test("a release missing any required file never publishes", async (t) => {
  const dir = await folder(t, { "Hamstr.ipa": "ipa" });
  const { api, calls } = fakeGitHub();
  await assert.rejects(publishRelease({ api, dir, tag: "v1.0.1-1", target: "abc", name: "n", body: "b", log: quiet }), /missing Hamstr\.apk, Hamstr\.apk\.json, source\.json, Hamstr-icon\.png, Hamstr-Music-Windows\.exe/);
  assert.deepEqual(calls, []);
});

test("Android metadata must be present and match the APK before creating a draft", async (t) => {
  const files = complete();
  const swapped = files["Hamstr.apk"].replace("contents", "replaced");
  assert.equal(swapped.length, files["Hamstr.apk"].length);
  const metadata = JSON.parse(files["Hamstr.apk.json"]);
  for (const [fixture, error] of [
    [complete(REQUIRED_ASSETS.filter((name) => name !== "Hamstr.apk.json")), /missing Hamstr\.apk\.json/],
    [{ ...files, "Hamstr.apk.json": "{" }, /not valid JSON/],
    [{ ...files, "Hamstr.apk.json": JSON.stringify({ ...metadata, versionCode: undefined }) }, /invalid APK version metadata/],
    [{ ...files, "Hamstr.apk.json": JSON.stringify({ ...metadata, versionCode: 0 }) }, /invalid APK version metadata/],
    [{ ...files, "Hamstr.apk": swapped }, /doesn't match Hamstr\.apk/],
    [{ ...files, "Hamstr.apk": swapped + "!" }, /doesn't match Hamstr\.apk/],
  ]) {
    const dir = await folder(t, fixture);
    const { api, calls } = fakeGitHub();
    await assert.rejects(publishRelease({ api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet }), error);
    assert.deepEqual(calls, []);
  }
});

test("a wrong digest for either uploaded Android file leaves the draft unpublished", async (t) => {
  const dir = await folder(t, complete());
  for (const name of ["Hamstr.apk", "Hamstr.apk.json"]) {
    const { api, calls } = fakeGitHub({ fail: { wrongDigest: name } });
    await assert.rejects(publishRelease({ api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet }),
      /doesn't match the built files \(Hamstr\.apk(?:\.json)?\)/);
    assert.ok(!names(calls).includes("updateRelease"));
  }
});

test("a failed upload leaves an unpublished draft and the previous latest untouched", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls, state } = fakeGitHub({
    releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }],
    fail: { uploadAsset: (name) => name === "source.json" && new GitHubError("POST upload returned 502", 502) },
  });
  await assert.rejects(publishRelease({ api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet }), /returned 502/);
  assert.ok(!names(calls).includes("updateRelease"));
  assert.equal(state.releases.find((release) => release.tag_name === "v1.0.2-2").draft, true);
  assert.equal(await latestTag(api), "v1.0.1-1");
});

test("an upload that GitHub stores with the wrong size is caught before publishing", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }], fail: { wrongSize: "Hamstr.apk" } });
  await assert.rejects(publishRelease({ api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet }), /doesn't match the built files \(Hamstr\.apk\)/);
  assert.ok(!names(calls).includes("updateRelease"));
  assert.equal(await latestTag(api), "v1.0.1-1");
});

test("a failed publish step keeps the previous latest", async (t) => {
  const dir = await folder(t, complete());
  const { api } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }], fail: { updateRelease: new GitHubError("PATCH returned 500", 500) } });
  await assert.rejects(publishRelease({ api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet }), /returned 500/);
  assert.equal(await latestTag(api), "v1.0.1-1");
});

test("a re-run deletes its own unfinished draft and publishes a fresh one", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls, state } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }, { id: 7, tag_name: "v1.0.2-2", draft: true, assets: [{ name: "Hamstr.ipa", size: 1, state: "uploaded" }] }] });
  await publishRelease({ api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet });
  assert.deepEqual(calls.slice(0, 2), [["listReleases"], ["deleteRelease", 7]]);
  assert.equal(state.releases.filter((release) => release.tag_name === "v1.0.2-2").length, 1);
  assert.equal(await latestTag(api), "v1.0.2-2");
});

test("a tag that's already published with other files, or exists without a release, is never touched", async (t) => {
  const dir = await folder(t, complete());
  const published = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.2-2", latest: true }] });
  await assert.rejects(publishRelease({ api: published.api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet }), /already published/);
  assert.deepEqual(names(published.calls), ["listReleases"]);
  const bareTag = fakeGitHub({ tags: ["v1.0.2-2"] });
  await assert.rejects(publishRelease({ api: bareTag.api, dir, tag: "v1.0.2-2", target: "abc", name: "n", body: "b", log: quiet }), /already exists without a release/);
  assert.ok(!names(bareTag.calls).includes("createRelease"));
});

const publish = (api, dir, tag, log = quiet) => publishRelease({ api, dir, tag, target: "abc", name: "n", body: "b", log });
const writes = (calls) => names(calls).filter((name) => ["createRelease", "uploadAsset", "updateRelease", "deleteRelease"].includes(name));

test("regression: an older run finishing after a newer one is published never replaces it", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.3-3", latest: true }] });
  await publish(api, dir, "v1.0.5-5");
  calls.length = 0;
  await assert.rejects(publish(api, dir, "v1.0.4-4"), /Not publishing v1\.0\.4-4: a newer run already published v1\.0\.5-5/);
  assert.deepEqual(writes(calls), []);
  assert.equal(await latestTag(api), "v1.0.5-5");
});

test("stale runs are judged by run number, not by which release is marked latest", async (t) => {
  // After a manual rollback (an older release set as latest), a newer one still exists.
  const dir = await folder(t, complete());
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.3-3", latest: true }, { id: 2, tag_name: "v1.0.6-6" }] });
  await assert.rejects(publish(api, dir, "v1.0.5-5"), /a newer run already published v1\.0\.6-6/);
  assert.deepEqual(writes(calls), []);
  await publish(api, dir, "v1.0.7-7");
  assert.equal(await latestTag(api), "v1.0.7-7");
});

test("a newer release published while this one uploads stops it before publishing", async (t) => {
  const dir = await folder(t, complete());
  let fake;
  fake = fakeGitHub({
    releases: [{ id: 1, tag_name: "v1.0.3-3", latest: true }],
    fail: {
      uploadAsset: (name) => {
        if (name === "Hamstr.ipa") fake.state.releases.push({ id: 50, tag_name: "v1.0.9-9", draft: false, latest: false, assets: [] });
        return false;
      },
    },
  });
  await assert.rejects(publish(fake.api, dir, "v1.0.4-4"), /a newer run published v1\.0\.9-9 meanwhile/);
  assert.ok(!names(fake.calls).includes("updateRelease"));
  assert.equal(fake.state.releases.find((release) => release.tag_name === "v1.0.4-4").draft, true);
});

test("a tag without a run number is refused", async (t) => {
  const dir = await folder(t, complete());
  await assert.rejects(publish(fakeGitHub().api, dir, "latest"), /doesn't end with a run number/);
});

test("lost response: GitHub published it, the request failed here, and the run confirms success", async (t) => {
  const dir = await folder(t, complete());
  const lines = [];
  const { api } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }], fail: { lostUpdate: true } });
  const result = await publish(api, dir, "v1.0.2-2", (line) => lines.push(line));
  assert.equal(result.tag, "v1.0.2-2");
  assert.ok(lines.some((line) => line.startsWith("The publish request reported an error, but GitHub shows v1.0.2-2 published")));
  assert.equal(await latestTag(api), "v1.0.2-2");
});

test("failed reconciliation is reported as an unknown outcome, never as unpublished", async (t) => {
  const dir = await folder(t, complete());
  const readBack = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }], fail: { lostUpdate: true, getRelease: new GitHubError("GET /releases/101 returned 502", 502) } });
  await assert.rejects(publish(readBack.api, dir, "v1.0.2-2"), (error) => error instanceof UnknownOutcomeError && /socket hang up.*Reading the release back failed.*returned 502.*unknown whether v1\.0\.2-2/s.test(error.message));
  let fake;
  fake = fakeGitHub({
    releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }],
    fail: { latestRelease: () => fake.state.releases.some((release) => release.tag_name === "v1.0.2-2" && !release.draft) && new GitHubError("GET /releases/latest returned 503", 503) },
  });
  await assert.rejects(publish(fake.api, dir, "v1.0.2-2"), (error) => error instanceof UnknownOutcomeError && /is published, but checking the latest release failed/.test(error.message));
});

test("a re-run after an unknown outcome confirms the published release and changes nothing", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }], fail: { lostUpdate: true, getRelease: new GitHubError("returned 502", 502) } });
  await assert.rejects(publish(api, dir, "v1.0.2-2"), UnknownOutcomeError);
  calls.length = 0;
  const result = await publish(api, dir, "v1.0.2-2");
  assert.equal(result.alreadyPublished, true);
  assert.deepEqual(writes(calls), []);
  assert.equal(await latestTag(api), "v1.0.2-2");
});

test("a published release of this run that isn't the latest is left alone", async (t) => {
  const dir = await folder(t, complete());
  const fake = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true }] });
  await publish(fake.api, dir, "v1.0.2-2");
  for (const release of fake.state.releases) release.latest = release.tag_name === "v1.0.1-1";
  fake.calls.length = 0;
  await assert.rejects(publish(fake.api, dir, "v1.0.2-2"), /already published, but v1\.0\.1-1 is the latest\. It's left as it is/);
  assert.deepEqual(writes(fake.calls), []);
});

test("SideStore update rule: a release must have a higher version than every published one", async (t) => {
  // SideStore offers an update only when x.y.z goes up; the same version with a higher build
  // number isn't offered on the stable channel, so publishing it would strand everyone.
  const dir = await folder(t, complete());
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.2.0-5", latest: true }] });
  for (const tag of ["v1.2.0-6", "v1.1.9-7", "v0.9.0-8"]) {
    await assert.rejects(publish(api, dir, tag), new RegExp(`Not publishing ${tag.replaceAll(".", "\\.")}: SideStore only offers an update when the version goes up, and v1\\.2\\.0-5 already has version .* or higher\\. Raise "version" in Hamstr's app\\.json`));
  }
  assert.deepEqual(writes(calls), []);
  await publish(api, dir, "v1.2.1-9");
  assert.equal(await latestTag(api), "v1.2.1-9");
  await publish(api, dir, "v1.10.0-10");
  assert.equal(await latestTag(api), "v1.10.0-10", "versions are compared as numbers, not text");
});

test("SideStore update rule: still checked after the uploads, and a rollback doesn't lower the bar", async (t) => {
  const dir = await folder(t, complete());
  let fake;
  fake = fakeGitHub({
    releases: [{ id: 1, tag_name: "v1.0.3-3", latest: true }],
    fail: {
      uploadAsset: (name) => {
        // Published meanwhile by hand with a lower run number but the same version.
        if (name === "Hamstr.ipa") fake.state.releases.push({ id: 50, tag_name: "v1.1.0-2", draft: false, latest: false, assets: [] });
        return false;
      },
    },
  });
  await assert.rejects(publish(fake.api, dir, "v1.1.0-4"), /already has version 1\.1\.0 or higher\. .* The draft stays unpublished/);
  assert.ok(!names(fake.calls).includes("updateRelease"));

  // After a manual rollback to an older release, the newest published version still counts.
  const rolledBack = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.3-3", latest: true }, { id: 2, tag_name: "v1.2.0-6" }] });
  await assert.rejects(publish(rolledBack.api, dir, "v1.1.0-8"), /v1\.2\.0-6 already has version 1\.1\.0 or higher/);
});

test("a re-run of a published release is still confirmed, not refused as 'not newer'", async (t) => {
  const dir = await folder(t, complete());
  const { api } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.3-3", latest: true }] });
  await publish(api, dir, "v1.0.4-4");
  const again = await publish(api, dir, "v1.0.4-4");
  assert.equal(again.alreadyPublished, true);
});

test("release tags must carry x.y.z; hand-made tags without one aren't compared", async (t) => {
  const dir = await folder(t, complete());
  await assert.rejects(publish(fakeGitHub().api, dir, "v1.0-4"), /doesn't start with an x\.y\.z version/);
  await assert.rejects(publish(fakeGitHub().api, dir, "v1.0.0-beta-4"), /doesn't start with an x\.y\.z version/);
  const { api } = fakeGitHub({ releases: [{ id: 1, tag_name: "manual-backup", latest: true }] });
  await publish(api, dir, "v1.0.0-4");
  assert.deepEqual(versionOfTag("v1.10.2-33"), [1, 10, 2]);
  assert.equal(versionOfTag("v01.0.0-1"), null);
  assert.ok(compareVersions([1, 10, 0], [1, 9, 9]) > 0);
  assert.equal(compareVersions([2, 0, 0], [2, 0, 0]), 0);
});

test("dry run reports a version that a real run would refuse, without failing", async (t) => {
  const { api } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.0-3", latest: true }] });
  const dir = await folder(t, { "Hamstr.ipa": "ipa" });
  const lines = [];
  await dryRun({ api, dir, tag: "v1.0.0-dry-run", version: "1.0.0", log: (line) => lines.push(line) });
  assert.ok(lines.some((line) => line.startsWith("A real run would refuse to publish: SideStore only offers an update when the version goes up")));
  lines.length = 0;
  await dryRun({ api, dir, tag: "v1.0.1-dry-run", version: "1.0.1", log: (line) => lines.push(line) });
  assert.ok(!lines.some((line) => line.startsWith("A real run would refuse")));
  await assert.rejects(dryRun({ api, dir, tag: "v1.0-dry-run", version: "1.0", log: quiet }), /isn't x\.y\.z/);
  assert.deepEqual(writes(fakeGitHub().calls), []);
});

test("run numbers are read from release tags", () => {
  assert.equal(runNumberOf("v1.0.12-12"), 12);
  assert.equal(runNumberOf("v2.1.0-beta-3"), 3);
  assert.equal(runNumberOf("v1.0.0"), null);
  assert.equal(runNumberOf(undefined), null);
});

test("shortcut: carried over and checked against GitHub's size and digest", async (t) => {
  const dir = await folder(t, {});
  const data = Buffer.from("shortcut bytes");
  const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
  const { api, state } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true, assets: [{ id: 5, name: SHORTCUT, size: data.length, digest }] }] });
  state.uploads.set(5, data);
  assert.deepEqual(await carryOverShortcut({ api, dir, log: quiet }), { from: "v1.0.1-1", size: data.length });
  assert.deepEqual(await readFile(join(dir, SHORTCUT)), data);
});

test("shortcut: a corrupted or truncated download stops the run", async (t) => {
  const data = Buffer.from("shortcut bytes");
  for (const [asset, downloaded, error] of [
    [{ id: 5, name: SHORTCUT, size: data.length + 3 }, data, /downloaded as 14 bytes, GitHub lists 17/],
    [{ id: 5, name: SHORTCUT, size: data.length, digest: `sha256:${"0".repeat(64)}` }, data, /doesn't match GitHub's digest/],
  ]) {
    const dir = await folder(t, {});
    const { api, state } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.1-1", latest: true, assets: [asset] }] });
    state.uploads.set(5, downloaded);
    await assert.rejects(carryOverShortcut({ api, dir, log: quiet }), error);
  }
});

test("shortcut: lookup or download errors fail closed instead of skipping it", async (t) => {
  const dir = await folder(t, {});
  const lookup = fakeGitHub({ fail: { latestRelease: new GitHubError("GET /releases/latest returned 503", 503) } });
  await assert.rejects(carryOverShortcut({ api: lookup.api, dir, log: quiet }), /returned 503/);
  const download = fakeGitHub({ releases: [{ id: 1, tag_name: "v1", latest: true, assets: [{ id: 5, name: SHORTCUT, size: 3 }] }], fail: { downloadAsset: new GitHubError("network down", 0) } });
  await assert.rejects(carryOverShortcut({ api: download.api, dir, log: quiet }), /network down/);
});

test("shortcut: skipped when there is no release or only the legacy export", async (t) => {
  const dir = await folder(t, {});
  assert.equal(await carryOverShortcut({ api: fakeGitHub().api, dir, log: quiet }), null);
  const legacy = { id: 5, name: "Temufy-Auto-Refresh.shortcut", size: 16 };
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1", latest: true, assets: [legacy] }] });
  assert.equal(await carryOverShortcut({ api, dir, log: quiet }), null);
  assert.ok(!calls.some(([method]) => method === "downloadAsset"));
});

test("the API client treats only 404 as 'no release'; other statuses and network errors throw", async () => {
  const respond = (status, body = {}) => async () => new Response(status === 204 ? null : JSON.stringify(body), { status });
  assert.equal(await createGitHubApi({ token: "t", repo: "o/r", fetch: respond(404) }).latestRelease(), null);
  assert.deepEqual(await createGitHubApi({ token: "t", repo: "o/r", fetch: respond(200, { tag_name: "v1" }) }).latestRelease(), { tag_name: "v1" });
  for (const status of [401, 403, 500]) {
    await assert.rejects(createGitHubApi({ token: "t", repo: "o/r", fetch: respond(status) }).latestRelease(), (error) => error.status === status);
  }
  await assert.rejects(createGitHubApi({ token: "t", repo: "o/r", fetch: async () => { throw new Error("ECONNRESET"); } }).latestRelease(), /failed: ECONNRESET/);
  assert.equal(await createGitHubApi({ token: "t", repo: "o/r", fetch: respond(404) }).tagExists("v1"), false);
  assert.equal(await createGitHubApi({ token: "t", repo: "o/r", fetch: respond(200, { ref: "refs/tags/v1" }) }).tagExists("v1"), true);
});

test("the API client never puts the token in an error message", async () => {
  const api = createGitHubApi({ token: "secret-token-value", repo: "o/r", fetch: async () => new Response("{}", { status: 500 }) });
  await assert.rejects(api.listReleases(), (error) => !error.message.includes("secret-token-value"));
});

test("dry run: reads only, reports what's still missing, and fails on broken builds", async (t) => {
  const { api, calls } = fakeGitHub();
  const lines = [];
  const dir = await folder(t, { "Hamstr.ipa": "ipa" });
  assert.deepEqual((await dryRun({ api, dir, tag: "v1", log: (line) => lines.push(line) })).missing, REQUIRED_ASSETS.slice(1));
  assert.ok(lines.some((line) => line.startsWith("Publishing stays off until the release also has: Hamstr.apk")));
  assert.deepEqual(names(calls), ["latestRelease"]);
  await assert.rejects(dryRun({ api, dir: await folder(t, { "Hamstr.ipa": "" }), tag: "v1", log: quiet }), /empty Hamstr\.ipa/);
});

test("release text records the full Hamstr commit", () => {
  assert.match(releaseText({ version: "1.0.0", temufySha: SHA, runNumber: 3 }).body, new RegExp(SHA));
  assert.equal(releaseText({ version: "1.0.0", temufySha: SHA, runNumber: 3 }).name, "Hamstr 1.0.0 (build 3)");
});


test("carries all three signed localized shortcuts without picking up unrelated assets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "localized-shortcuts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = Buffer.from("signed shortcut");
  const names = ["en", "es", "ca"].map((locale) => `Hamstr-Auto-Refresh-${locale}.shortcut`);
  const latest = { tag_name: "v1.0.0-3", assets: [...names, "not-a-shortcut.txt"].map((name, id) => ({ id, name, size: data.length })) };
  const calls = [];
  const api = { latestRelease: async () => latest, downloadAsset: async (id) => { calls.push(id); return data; } };
  assert.deepEqual(await carryOverShortcut({ api, dir, log: quiet }), { from: latest.tag_name, size: data.length * 3 });
  assert.deepEqual(calls, [0, 1, 2]);
  for (const name of names) assert.deepEqual(await readFile(join(dir, name)), data);
});
