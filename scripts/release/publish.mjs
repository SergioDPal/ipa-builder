// Publishes one Hamstr release with fixed asset names (see README, "Hamstr public releases").
//
// Order, so a failure never silently changes what releases/latest/download/<file> serves:
//   1. Check the built files: every required name present and non-empty, nothing unexpected,
//      and Android metadata matching the APK.
//   2. Carry the hand-uploaded shortcut over from the current latest release. This fails closed:
//      only GitHub confirming there's no release (404) or no shortcut skips it; any other lookup
//      or download error stops the run, and the copy is checked against GitHub's size and digest.
//   3. If this run's tag is already published (an earlier attempt of the same run succeeded),
//      confirm it matches and stop; a published release is never deleted or changed. Refuse stale
//      runs: the run number is the release's identity, and a run older than the newest published
//      release never publishes, whatever order the runs finished in. Refuse a version that isn't
//      higher than every published one: SideStore only offers an update when the version (x.y.z)
//      goes up, and the build number (the run number) only breaks ties on its beta channels.
//      Refuse a bare git tag; delete an unfinished draft with this tag left by an earlier attempt.
//   4. Create a draft, upload every file, check names, sizes and states on GitHub, and check
//      again that no newer release was published meanwhile.
//   5. Publish the draft as latest, then read the release back to learn what actually happened:
//      published and latest (success), still a draft (failure, previous latest untouched), or
//      unknown (GitHub couldn't be read back: check the Releases page before starting a new run).
// Runs are never re-run (the workflows refuse it); the same-tag draft handling below is a safeguard.
// Going back to an older release is a separate, manual operation (see README), not a run.
//
// Usage: node scripts/release/publish.mjs --dir <assets> --tag <tag> --target <ipa-builder sha>
//          --version <app version> --temufy-sha <full sha> [--dry-run]
// Env: GH_TOKEN, GITHUB_REPOSITORY. --dry-run only reads from GitHub.
import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ANDROID_APK = "Hamstr.apk";
const ANDROID_METADATA = "Hamstr.apk.json";

export const SHORTCUT = "Hamstr-Auto-Refresh.shortcut";

// Every public release must contain all of these: the setup wizard links to each one under
// releases/latest/download/ (source.json links to the .ipa and icon of its own release). A run
// missing any of them never publishes; the dry run reports what's missing (both Android files unless the
// pull request has the eas-build label). release-build.yml builds the four desktop apps under
// these exact names (checked by build-checks.test.mjs).
export const REQUIRED_ASSETS = Object.freeze([
  "Hamstr.ipa",
  ANDROID_APK,
  ANDROID_METADATA,
  "source.json",
  "Hamstr-icon.png",
  "Hamstr-Music-Windows.exe",
  "Hamstr-Music-macOS-arm64.dmg",
  "Hamstr-Music-macOS-x64.dmg",
  "Hamstr-Music-Linux.AppImage",
]);
export const OPTIONAL_ASSETS = Object.freeze([
  SHORTCUT,
  ...["en", "es", "ca"].map((locale) => `Hamstr-Auto-Refresh-${locale}.shortcut`),
]);

// The run number at the end of a release tag (v<version>-<run number>): the release's identity.
const RUN_TAG = /^v.+-(\d+)$/;
export function runNumberOf(tag) {
  const match = RUN_TAG.exec(tag ?? "");
  return match ? Number(match[1]) : null;
}

// The x.y.z at the start of a release tag (v<x.y.z>-<run number>), as numbers.
const VERSION_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-\d+$/;
export function versionOfTag(tag) {
  const match = VERSION_TAG.exec(tag ?? "");
  return match ? match.slice(1, 4).map(Number) : null;
}

export function compareVersions(a, b) {
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index] - b[index];
  return 0;
}

// Published releases whose version is the same as or higher than this one. Tags that don't carry
// an x.y.z (made by hand) aren't compared.
export function notOlderPublished(releases, version, exceptTag) {
  return releases
    .filter((release) => !release.draft && release.tag_name !== exceptTag)
    .filter((release) => {
      const published = versionOfTag(release.tag_name);
      return published !== null && compareVersions(published, version) >= 0;
    })
    .map((release) => release.tag_name);
}

const notNewerMessage = (version, tags) =>
  `SideStore only offers an update when the version goes up, and ${tags.join(", ")} already has version ${version.join(".")} or higher. Raise "version" in Hamstr's app.json, then start a new run.`;

// The publish request's outcome couldn't be confirmed either way.
export class UnknownOutcomeError extends Error {}

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createGitHubApi({ token, repo, fetch = globalThis.fetch, api = "https://api.github.com", uploads = "https://uploads.github.com" }) {
  const base = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "temufy-release" };
  const call = async (method, url, { body, expect = [200], headers = {}, raw = false } = {}) => {
    let response;
    try {
      response = await fetch(url, { method, headers: { ...base, ...headers }, body });
    } catch (error) {
      throw new GitHubError(`${method} ${new URL(url).pathname} failed: ${error.message}`, 0);
    }
    if (!expect.includes(response.status)) throw new GitHubError(`${method} ${new URL(url).pathname} returned ${response.status}`, response.status);
    if (raw) return response;
    return response.status === 204 ? null : response.json();
  };
  const notFoundAs = async (promise, value) => {
    try {
      return await promise;
    } catch (error) {
      if (error.status === 404) return value;
      throw error;
    }
  };
  const repoUrl = `${api}/repos/${repo}`;
  return {
    // null only when GitHub confirms there's no published release; any other failure throws.
    latestRelease: () => notFoundAs(call("GET", `${repoUrl}/releases/latest`), null),
    // Drafts are only visible in the list (not by tag), so look there.
    listReleases: () => call("GET", `${repoUrl}/releases?per_page=100`),
    getRelease: (id) => call("GET", `${repoUrl}/releases/${id}`),
    tagExists: async (tag) => (await notFoundAs(call("GET", `${repoUrl}/git/ref/tags/${encodeURIComponent(tag)}`), null)) !== null,
    createRelease: (data) => call("POST", `${repoUrl}/releases`, { body: JSON.stringify(data), expect: [201] }),
    updateRelease: (id, data) => call("PATCH", `${repoUrl}/releases/${id}`, { body: JSON.stringify(data) }),
    deleteRelease: (id) => call("DELETE", `${repoUrl}/releases/${id}`, { expect: [204] }),
    listAssets: (id) => call("GET", `${repoUrl}/releases/${id}/assets?per_page=100`),
    uploadAsset: (id, name, data) => call("POST", `${uploads}/repos/${repo}/releases/${id}/assets?name=${encodeURIComponent(name)}`, {
      body: data, expect: [201], headers: { "content-type": "application/octet-stream" },
    }),
    downloadAsset: async (assetId) => {
      const response = await call("GET", `${repoUrl}/releases/assets/${assetId}`, { raw: true, headers: { accept: "application/octet-stream" } });
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

export async function localAssets(dir) {
  const assets = new Map();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile()) throw new Error(`Unexpected non-file in the release folder: ${entry.name}`);
    const path = join(dir, entry.name);
    assets.set(entry.name, { path, size: (await stat(path)).size });
  }
  return assets;
}

export function checkAssets(assets, { required = REQUIRED_ASSETS, optional = OPTIONAL_ASSETS } = {}) {
  const names = [...assets.keys()];
  return {
    missing: required.filter((name) => !assets.has(name)),
    empty: names.filter((name) => assets.get(name).size === 0),
    unexpected: names.filter((name) => !required.includes(name) && !optional.includes(name)),
  };
}

function sha256(data) {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

// Check the stamped pair and retain the exact bytes that were verified for upload.
async function verifiedAndroidAssets(assets) {
  const files = new Map();
  const apk = assets.get(ANDROID_APK);
  const sidecar = assets.get(ANDROID_METADATA);
  if (!apk && !sidecar) return files;
  if (!apk || !sidecar) throw new Error(ANDROID_APK + " and " + ANDROID_METADATA + " must be supplied together.");

  const [apkBytes, sidecarBytes] = await Promise.all([readFile(apk.path), readFile(sidecar.path)]);
  let metadata;
  try {
    metadata = JSON.parse(sidecarBytes.toString("utf8"));
  } catch {
    throw new Error(ANDROID_METADATA + " is not valid JSON.");
  }
  if (metadata?.schema !== 1 || metadata.package !== "com.myhamstr.app" ||
      !Number.isSafeInteger(metadata.versionCode) || metadata.versionCode <= 0 ||
      typeof metadata.versionName !== "string" || !/^\d+\.\d+\.\d+$/.test(metadata.versionName)) {
    throw new Error(ANDROID_METADATA + " has invalid APK version metadata.");
  }
  const digest = sha256(apkBytes);
  if (metadata.apk?.name !== ANDROID_APK || apkBytes.length === 0 ||
      metadata.apk.size !== apkBytes.length || metadata.apk.sha256 !== digest.slice("sha256:".length)) {
    throw new Error(ANDROID_METADATA + " doesn't match " + ANDROID_APK + " (name, size or SHA-256).");
  }

  apk.digest = digest;
  sidecar.digest = sha256(sidecarBytes);
  files.set(ANDROID_APK, apkBytes);
  files.set(ANDROID_METADATA, sidecarBytes);
  return files;
}

export async function carryOverShortcut({ api, dir, log = console.log }) {
  const latest = await api.latestRelease();
  if (!latest) {
    log("No published release yet: no shortcut to carry over.");
    return null;
  }
  const assets = (latest.assets ?? []).filter(({ name }) => OPTIONAL_ASSETS.includes(name));
  if (!assets.length) {
    log(`${latest.tag_name} has no supported shortcuts: nothing to carry over.`);
    return null;
  }
  let size = 0;
  for (const asset of assets) {
    const data = await api.downloadAsset(asset.id);
    if (data.length !== asset.size) throw new Error(`${asset.name} from ${latest.tag_name} downloaded as ${data.length} bytes, GitHub lists ${asset.size}.`);
    if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:") && sha256(data) !== asset.digest) {
      throw new Error(`${asset.name} from ${latest.tag_name} doesn't match GitHub's digest.`);
    }
    await writeFile(join(dir, asset.name), data);
    size += data.length;
    log(`Carried over ${asset.name} (${data.length} bytes) from ${latest.tag_name}.`);
  }
  return { from: latest.tag_name, size };
}

function describe({ missing, empty, unexpected }) {
  return [
    missing.length > 0 && `missing ${missing.join(", ")}`,
    empty.length > 0 && `empty ${empty.join(", ")}`,
    unexpected.length > 0 && `unexpected ${unexpected.join(", ")}`,
  ].filter(Boolean).join("; ");
}

function assetMismatches(local, remoteAssets) {
  const remote = new Map(remoteAssets.map((asset) => [asset.name, asset]));
  const wrong = [...local].filter(([name, { size, digest }]) => {
    const asset = remote.get(name);
    return asset?.size !== size || asset.state !== "uploaded" || (digest !== undefined && asset.digest !== digest);
  }).map(([name]) => name);
  const extra = [...remote.keys()].filter((name) => !local.has(name));
  return [...wrong, ...extra];
}

function newerPublished(releases, runNumber) {
  return releases.filter((release) => !release.draft && runNumberOf(release.tag_name) > runNumber).map((release) => release.tag_name);
}

export async function publishRelease({ api, dir, tag, target, name, body, required = REQUIRED_ASSETS, optional = OPTIONAL_ASSETS, log = console.log }) {
  const runNumber = runNumberOf(tag);
  if (runNumber === null) throw new Error(`${tag} doesn't end with a run number (v<version>-<run number>).`);
  const version = versionOfTag(tag);
  if (version === null) throw new Error(`${tag} doesn't start with an x.y.z version (v<x.y.z>-<run number>).`);
  const assets = await localAssets(dir);
  const problems = checkAssets(assets, { required, optional });
  if (problems.missing.length + problems.empty.length + problems.unexpected.length > 0) {
    throw new Error(`Not publishing ${tag}: ${describe(problems)}.`);
  }

  const androidFiles = await verifiedAndroidAssets(assets);

  const releases = await api.listReleases();
  const existing = releases.find((release) => release.tag_name === tag);
  if (existing && !existing.draft) {
    // An earlier attempt of this run published it (for example its response was lost). Never touch it.
    const mismatches = assetMismatches(assets, existing.assets ?? []);
    if (mismatches.length > 0) throw new Error(`${tag} is already published with different files (${mismatches.join(", ")}). It's left as it is; start a new run for a new release.`);
    const latest = await api.latestRelease();
    if (latest?.tag_name !== tag) throw new Error(`${tag} is already published, but ${latest?.tag_name ?? "no release"} is the latest. It's left as it is.`);
    log(`${tag} was already published by an earlier attempt of this run, with these files, as the latest release. Nothing to do.`);
    return { tag, assets: [...assets.keys()], alreadyPublished: true };
  }
  const newer = newerPublished(releases, runNumber);
  if (newer.length > 0) throw new Error(`Not publishing ${tag}: a newer run already published ${newer.join(", ")}. Older runs never replace newer releases.`);
  const notOlder = notOlderPublished(releases, version, tag);
  if (notOlder.length > 0) throw new Error(`Not publishing ${tag}: ${notNewerMessage(version, notOlder)}`);
  if (!existing && await api.tagExists(tag)) throw new Error(`The tag ${tag} already exists without a release. Start a new run for a new release.`);
  if (existing) {
    log(`Deleting the unfinished draft ${tag} left by an earlier attempt.`);
    await api.deleteRelease(existing.id);
  }

  const draft = await api.createRelease({ tag_name: tag, target_commitish: target, name, body, draft: true, make_latest: "false" });
  log(`Created draft ${tag}. Until it's published, the current latest release is untouched.`);
  for (const [assetName, { path, size }] of assets) {
    await api.uploadAsset(draft.id, assetName, androidFiles.get(assetName) ?? await readFile(path));
    log(`Uploaded ${assetName} (${size} bytes).`);
  }
  const mismatches = assetMismatches(assets, await api.listAssets(draft.id));
  if (mismatches.length > 0) throw new Error(`The draft ${tag} doesn't match the built files (${mismatches.join(", ")}); not publishing.`);
  const releasesNow = await api.listReleases();
  const newerNow = newerPublished(releasesNow, runNumber);
  if (newerNow.length > 0) throw new Error(`Not publishing ${tag}: a newer run published ${newerNow.join(", ")} meanwhile. The draft stays unpublished.`);
  const notOlderNow = notOlderPublished(releasesNow, version, tag);
  if (notOlderNow.length > 0) throw new Error(`Not publishing ${tag}: ${notNewerMessage(version, notOlderNow)} The draft stays unpublished.`);

  return publishDraft({ api, draft, tag, assets, log });
}

// Publishes the draft, then reads the real state back: the request can succeed on GitHub and
// still fail here (lost response), or fail after GitHub applied it.
async function publishDraft({ api, draft, tag, assets, log }) {
  let requestError = null;
  try {
    await api.updateRelease(draft.id, { draft: false, make_latest: "true" });
  } catch (error) {
    requestError = error;
  }
  const requestNote = requestError ? `The publish request failed (${requestError.message}). ` : "";
  const unknown = (what, error) => new UnknownOutcomeError(`${requestNote}${what} (${error.message}), so it's unknown whether ${tag} is the latest release. Check the Releases page before starting a new run; nothing ever changes a published release.`);

  let release;
  try {
    release = await api.getRelease(draft.id);
  } catch (error) {
    throw unknown("Reading the release back failed", error);
  }
  if (release.draft) throw new Error(`${requestNote}${tag} wasn't published: it's still a draft, and the previous latest release is untouched. Delete the draft on the Releases page; if a new build is really needed, start a new run (runs are never re-run).`);

  let latest;
  try {
    latest = await api.latestRelease();
  } catch (error) {
    throw unknown(`${tag} is published, but checking the latest release failed`, error);
  }
  if (latest?.tag_name !== tag) throw new Error(`${requestNote}${tag} is published, but GitHub reports ${latest?.tag_name ?? "no release"} as the latest. Check the Releases page.`);
  if (requestError) log(`The publish request reported an error, but GitHub shows ${tag} published as the latest release.`);
  log(`Published ${tag} as the latest release with ${[...assets.keys()].join(", ")}.`);
  return { tag, assets: [...assets.keys()] };
}

// Read-only: what a real run would do with these files, without writing to GitHub.
export async function dryRun({ api, dir, tag, version, required = REQUIRED_ASSETS, optional = OPTIONAL_ASSETS, log = console.log }) {
  await carryOverShortcut({ api, dir, log });
  if (version !== undefined) {
    // Reported, not failed: between releases Hamstr's version is normally the published one.
    const parsed = versionOfTag(`v${version}-0`);
    if (parsed === null) throw new Error(`Hamstr's version ${version} isn't x.y.z; SideStore couldn't order releases.`);
    const notOlder = notOlderPublished(await api.listReleases(), parsed, null);
    if (notOlder.length > 0) log(`A real run would refuse to publish: ${notNewerMessage(parsed, notOlder)}`);
  }
  const assets = await localAssets(dir);
  const { missing, empty, unexpected } = checkAssets(assets, { required, optional });
  if (empty.length > 0 || unexpected.length > 0) throw new Error(`The build produced ${describe({ missing: [], empty, unexpected })}.`);
  await verifiedAndroidAssets(assets);
  log(`Dry run for ${tag}: built ${[...assets.keys()].join(", ")}.`);
  if (missing.length > 0) log(`Publishing stays off until the release also has: ${missing.join(", ")}.`);
  else log("Every required file is there: a real run would publish.");
  return { missing };
}

export function releaseText({ version, temufySha, runNumber }) {
  return {
    name: `Hamstr ${version} (build ${runNumber})`,
    body: [
      `Hamstr ${version}, built from Hamstr commit ${temufySha}.`,
      "Unsigned builds for people who run their own Hamstr backend: the app asks for your own Worker URL.",
    ].join("\n\n"),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      dir: { type: "string" }, tag: { type: "string" }, target: { type: "string" },
      version: { type: "string" }, "temufy-sha": { type: "string" }, "dry-run": { type: "boolean", default: false },
    },
  });
  for (const key of ["dir", "tag", "version", "temufy-sha", ...(values["dry-run"] ? [] : ["target"])]) {
    if (!values[key]) throw new Error(`--${key} is required.`);
  }
  if (!/^[0-9a-f]{40}$/.test(values["temufy-sha"])) throw new Error("--temufy-sha must be a full 40-character commit SHA.");
  const api = createGitHubApi({ token: process.env.GH_TOKEN, repo: process.env.GITHUB_REPOSITORY });
  const dir = resolve(values.dir);
  if (values["dry-run"]) {
    await dryRun({ api, dir, tag: values.tag, version: values.version });
    return;
  }
  if (!values.tag.startsWith(`v${values.version}-`)) throw new Error(`--tag must start with v${values.version}- (the Hamstr version being published).`);
  await carryOverShortcut({ api, dir });
  const runNumber = runNumberOf(values.tag);
  if (runNumber === null || String(runNumber) !== process.env.GITHUB_RUN_NUMBER) throw new Error(`--tag must end with this run's number (GITHUB_RUN_NUMBER ${process.env.GITHUB_RUN_NUMBER}).`);
  const { name, body } = releaseText({ version: values.version, temufySha: values["temufy-sha"], runNumber });
  await publishRelease({ api, dir, tag: values.tag, target: values.target, name, body });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
