import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { carryOverShortcut, createGitHubApi, dryRun, GitHubError, publishRelease, releaseText, REQUIRED_ASSETS, SHORTCUT } from "./publish.mjs";

const quiet = () => {};
const SHA = "0123456789abcdef0123456789abcdef01234567";

async function folder(t, files) {
  const dir = await mkdtemp(join(tmpdir(), "release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}

const complete = (names = REQUIRED_ASSETS) => Object.fromEntries(names.map((name) => [name, `contents of ${name}`]));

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
    listReleases: async () => { calls.push(["listReleases"]); maybeFail("listReleases"); return state.releases; },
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
      release.assets.push({ id: nextId++, name, size, state: "uploaded" });
    },
    listAssets: async (id) => { calls.push(["listAssets", id]); return state.releases.find((release) => release.id === id).assets; },
    updateRelease: async (id, data) => {
      calls.push(["updateRelease", id, data.draft, data.make_latest]);
      maybeFail("updateRelease");
      for (const release of state.releases) if (data.make_latest === "true") release.latest = false;
      const release = state.releases.find((candidate) => candidate.id === id);
      Object.assign(release, { draft: data.draft, latest: data.make_latest === "true" });
      state.tags.add(release.tag_name);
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
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.0-1", latest: true }] });
  await publishRelease({ api, dir, tag: "v1.0.0-2", target: "abc", name: "n", body: "b", log: quiet });
  assert.deepEqual(names(calls), ["listReleases", "tagExists", "createRelease", ...REQUIRED_ASSETS.map(() => "uploadAsset"), "listAssets", "updateRelease", "latestRelease"]);
  assert.deepEqual(calls.find(([name]) => name === "createRelease"), ["createRelease", "v1.0.0-2", true, "false"]);
  assert.deepEqual(calls.find(([name]) => name === "updateRelease").slice(2), [false, "true"]);
  assert.equal(await latestTag(api), "v1.0.0-2");
});

test("missing, empty or unexpected files publish nothing and make no GitHub calls", async (t) => {
  for (const files of [
    complete(REQUIRED_ASSETS.slice(1)),
    { ...complete(), "Temufy.apk": "" },
    { ...complete(), "notes.txt": "x" },
  ]) {
    const dir = await folder(t, files);
    const { api, calls } = fakeGitHub();
    await assert.rejects(publishRelease({ api, dir, tag: "v1", target: "abc", name: "n", body: "b", log: quiet }), /Not publishing v1: (missing Temufy.ipa|empty Temufy.apk|unexpected notes.txt)/);
    assert.deepEqual(calls, []);
  }
});

test("the temporary gate: only Temufy.ipa built (before #2-#4) never publishes", async (t) => {
  const dir = await folder(t, { "Temufy.ipa": "ipa" });
  const { api, calls } = fakeGitHub();
  await assert.rejects(publishRelease({ api, dir, tag: "v1", target: "abc", name: "n", body: "b", log: quiet }), /missing Temufy\.apk, source\.json, Temufy-Setup-Windows\.exe/);
  assert.deepEqual(calls, []);
});

test("a failed upload leaves an unpublished draft and the previous latest untouched", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls, state } = fakeGitHub({
    releases: [{ id: 1, tag_name: "v1.0.0-1", latest: true }],
    fail: { uploadAsset: (name) => name === "source.json" && new GitHubError("POST upload returned 502", 502) },
  });
  await assert.rejects(publishRelease({ api, dir, tag: "v1.0.0-2", target: "abc", name: "n", body: "b", log: quiet }), /returned 502/);
  assert.ok(!names(calls).includes("updateRelease"));
  assert.equal(state.releases.find((release) => release.tag_name === "v1.0.0-2").draft, true);
  assert.equal(await latestTag(api), "v1.0.0-1");
});

test("an upload that GitHub stores with the wrong size is caught before publishing", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.0-1", latest: true }], fail: { wrongSize: "Temufy.apk" } });
  await assert.rejects(publishRelease({ api, dir, tag: "v1.0.0-2", target: "abc", name: "n", body: "b", log: quiet }), /doesn't match the built files \(Temufy\.apk\)/);
  assert.ok(!names(calls).includes("updateRelease"));
  assert.equal(await latestTag(api), "v1.0.0-1");
});

test("a failed publish step keeps the previous latest", async (t) => {
  const dir = await folder(t, complete());
  const { api } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.0-1", latest: true }], fail: { updateRelease: new GitHubError("PATCH returned 500", 500) } });
  await assert.rejects(publishRelease({ api, dir, tag: "v1.0.0-2", target: "abc", name: "n", body: "b", log: quiet }), /returned 500/);
  assert.equal(await latestTag(api), "v1.0.0-1");
});

test("a re-run deletes its own unfinished draft and publishes a fresh one", async (t) => {
  const dir = await folder(t, complete());
  const { api, calls, state } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.0-1", latest: true }, { id: 7, tag_name: "v1.0.0-2", draft: true, assets: [{ name: "Temufy.ipa", size: 1, state: "uploaded" }] }] });
  await publishRelease({ api, dir, tag: "v1.0.0-2", target: "abc", name: "n", body: "b", log: quiet });
  assert.deepEqual(calls.slice(0, 2), [["listReleases"], ["deleteRelease", 7]]);
  assert.equal(state.releases.filter((release) => release.tag_name === "v1.0.0-2").length, 1);
  assert.equal(await latestTag(api), "v1.0.0-2");
});

test("a tag that's already published, or exists without a release, is never touched", async (t) => {
  const dir = await folder(t, complete());
  const published = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.0-2", latest: true }] });
  await assert.rejects(publishRelease({ api: published.api, dir, tag: "v1.0.0-2", target: "abc", name: "n", body: "b", log: quiet }), /already published/);
  assert.deepEqual(names(published.calls), ["listReleases"]);
  const bareTag = fakeGitHub({ tags: ["v1.0.0-2"] });
  await assert.rejects(publishRelease({ api: bareTag.api, dir, tag: "v1.0.0-2", target: "abc", name: "n", body: "b", log: quiet }), /already exists without a release/);
  assert.ok(!names(bareTag.calls).includes("createRelease"));
});

test("shortcut: carried over and checked against GitHub's size and digest", async (t) => {
  const dir = await folder(t, {});
  const data = Buffer.from("shortcut bytes");
  const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
  const { api, state } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.0-1", latest: true, assets: [{ id: 5, name: SHORTCUT, size: data.length, digest }] }] });
  state.uploads.set(5, data);
  assert.deepEqual(await carryOverShortcut({ api, dir, log: quiet }), { from: "v1.0.0-1", size: data.length });
  assert.deepEqual(await readFile(join(dir, SHORTCUT)), data);
});

test("shortcut: a corrupted or truncated download stops the run", async (t) => {
  const data = Buffer.from("shortcut bytes");
  for (const [asset, downloaded, error] of [
    [{ id: 5, name: SHORTCUT, size: data.length + 3 }, data, /downloaded as 14 bytes, GitHub lists 17/],
    [{ id: 5, name: SHORTCUT, size: data.length, digest: `sha256:${"0".repeat(64)}` }, data, /doesn't match GitHub's digest/],
  ]) {
    const dir = await folder(t, {});
    const { api, state } = fakeGitHub({ releases: [{ id: 1, tag_name: "v1.0.0-1", latest: true, assets: [asset] }] });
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

test("shortcut: skipped only when GitHub confirms there's no release or no shortcut", async (t) => {
  const dir = await folder(t, {});
  assert.equal(await carryOverShortcut({ api: fakeGitHub().api, dir, log: quiet }), null);
  assert.equal(await carryOverShortcut({ api: fakeGitHub({ releases: [{ id: 1, tag_name: "v1", latest: true }] }).api, dir, log: quiet }), null);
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
  const dir = await folder(t, { "Temufy.ipa": "ipa" });
  assert.deepEqual((await dryRun({ api, dir, tag: "v1", log: (line) => lines.push(line) })).missing, REQUIRED_ASSETS.slice(1));
  assert.ok(lines.some((line) => line.startsWith("Publishing stays off until the release also has: Temufy.apk")));
  assert.deepEqual(names(calls), ["latestRelease"]);
  await assert.rejects(dryRun({ api, dir: await folder(t, { "Temufy.ipa": "" }), tag: "v1", log: quiet }), /empty Temufy\.ipa/);
});

test("release text records the full Temufy commit", () => {
  assert.match(releaseText({ version: "1.0.0", temufySha: SHA, runNumber: 3 }).body, new RegExp(SHA));
  assert.equal(releaseText({ version: "1.0.0", temufySha: SHA, runNumber: 3 }).name, "Temufy 1.0.0 (build 3)");
});
