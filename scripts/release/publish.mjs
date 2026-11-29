// Publishes one Temufy release with fixed asset names (see README, "Temufy public releases").
//
// Order, so a failure never changes what releases/latest/download/<file> serves:
//   1. Check the built files: every required name present and non-empty, nothing unexpected.
//   2. Carry the hand-uploaded shortcut over from the current latest release. This fails closed:
//      only GitHub confirming there's no release (404) or no shortcut skips it; any other lookup
//      or download error stops the run, and the copy is checked against GitHub's size and digest.
//   3. Refuse a tag that already exists (published release or git tag); delete an unfinished
//      draft with the same tag left by an earlier attempt (a re-run reuses the run number).
//   4. Create a draft, upload every file, check names, sizes and states on GitHub.
//   5. Only then publish the draft as latest, and confirm GitHub serves it as latest.
// If 4 or 5 fail, the draft stays unpublished (re-running the workflow cleans it up) and the
// previous latest release is untouched.
//
// Usage: node scripts/release/publish.mjs --dir <assets> --tag <tag> --target <ipa-builder sha>
//          --version <app version> --temufy-sha <full sha> [--dry-run]
// Env: GH_TOKEN, GITHUB_REPOSITORY. --dry-run only reads from GitHub.
import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const SHORTCUT = "Temufy-Auto-Refresh.shortcut";

// Every public release must contain all of these: the setup wizard links to each one under
// releases/latest/download/. Temporary gate: until #2 (apk), #3 (source.json) and #4 (desktop)
// add their builds, publishing fails here on purpose; the dry run reports what's still missing.
export const REQUIRED_ASSETS = Object.freeze([
  "Temufy.ipa",
  "Temufy.apk",
  "source.json",
  "Temufy-Setup-Windows.exe",
  "Temufy-Setup-macOS-arm64.dmg",
  "Temufy-Setup-macOS-x64.dmg",
  "Temufy-Setup-Linux.AppImage",
]);
export const OPTIONAL_ASSETS = Object.freeze([SHORTCUT]);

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

export async function carryOverShortcut({ api, dir, log = console.log }) {
  const latest = await api.latestRelease();
  if (!latest) {
    log("No published release yet: no shortcut to carry over.");
    return null;
  }
  const asset = (latest.assets ?? []).find((candidate) => candidate.name === SHORTCUT);
  if (!asset) {
    log(`${latest.tag_name} has no ${SHORTCUT}: nothing to carry over.`);
    return null;
  }
  const data = await api.downloadAsset(asset.id);
  if (data.length !== asset.size) throw new Error(`${SHORTCUT} from ${latest.tag_name} downloaded as ${data.length} bytes, GitHub lists ${asset.size}.`);
  if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:") && sha256(data) !== asset.digest) {
    throw new Error(`${SHORTCUT} from ${latest.tag_name} doesn't match GitHub's digest.`);
  }
  await writeFile(join(dir, SHORTCUT), data);
  log(`Carried over ${SHORTCUT} (${data.length} bytes) from ${latest.tag_name}.`);
  return { from: latest.tag_name, size: data.length };
}

function describe({ missing, empty, unexpected }) {
  return [
    missing.length > 0 && `missing ${missing.join(", ")}`,
    empty.length > 0 && `empty ${empty.join(", ")}`,
    unexpected.length > 0 && `unexpected ${unexpected.join(", ")}`,
  ].filter(Boolean).join("; ");
}

export async function publishRelease({ api, dir, tag, target, name, body, required = REQUIRED_ASSETS, optional = OPTIONAL_ASSETS, log = console.log }) {
  const assets = await localAssets(dir);
  const problems = checkAssets(assets, { required, optional });
  if (problems.missing.length + problems.empty.length + problems.unexpected.length > 0) {
    throw new Error(`Not publishing ${tag}: ${describe(problems)}.`);
  }

  const existing = (await api.listReleases()).find((release) => release.tag_name === tag);
  if (existing && !existing.draft) throw new Error(`${tag} is already published. Start a new run for a new release.`);
  if (!existing && await api.tagExists(tag)) throw new Error(`The tag ${tag} already exists without a release. Start a new run for a new release.`);
  if (existing) {
    log(`Deleting the unfinished draft ${tag} left by an earlier attempt.`);
    await api.deleteRelease(existing.id);
  }

  const draft = await api.createRelease({ tag_name: tag, target_commitish: target, name, body, draft: true, make_latest: "false" });
  log(`Created draft ${tag}. If anything below fails, it stays an unpublished draft and the current latest release is untouched.`);
  for (const [assetName, { path, size }] of assets) {
    await api.uploadAsset(draft.id, assetName, await readFile(path));
    log(`Uploaded ${assetName} (${size} bytes).`);
  }

  const uploaded = new Map((await api.listAssets(draft.id)).map((asset) => [asset.name, asset]));
  const mismatches = [...assets].filter(([assetName, { size }]) => uploaded.get(assetName)?.size !== size || uploaded.get(assetName)?.state !== "uploaded").map(([assetName]) => assetName);
  const extra = [...uploaded.keys()].filter((assetName) => !assets.has(assetName));
  if (mismatches.length > 0 || extra.length > 0) {
    throw new Error(`The draft ${tag} doesn't match the built files (${[...mismatches, ...extra].join(", ")}); not publishing.`);
  }

  await api.updateRelease(draft.id, { draft: false, make_latest: "true" });
  const latest = await api.latestRelease();
  if (latest?.tag_name !== tag) throw new Error(`Published ${tag}, but GitHub reports ${latest?.tag_name ?? "no release"} as latest.`);
  log(`Published ${tag} as the latest release with ${[...assets.keys()].join(", ")}.`);
  return { tag, assets: [...assets.keys()] };
}

// Read-only: what a real run would do with these files, without writing to GitHub.
export async function dryRun({ api, dir, tag, required = REQUIRED_ASSETS, optional = OPTIONAL_ASSETS, log = console.log }) {
  await carryOverShortcut({ api, dir, log });
  const assets = await localAssets(dir);
  const { missing, empty, unexpected } = checkAssets(assets, { required, optional });
  if (empty.length > 0 || unexpected.length > 0) throw new Error(`The build produced ${describe({ missing: [], empty, unexpected })}.`);
  log(`Dry run for ${tag}: built ${[...assets.keys()].join(", ")}.`);
  if (missing.length > 0) log(`Publishing stays off until the release also has: ${missing.join(", ")}.`);
  else log("Every required file is there: a real run would publish.");
  return { missing };
}

export function releaseText({ version, temufySha, runNumber }) {
  return {
    name: `Temufy ${version} (build ${runNumber})`,
    body: [
      `Temufy ${version}, built from Temufy commit ${temufySha}.`,
      "Unsigned builds for people who run their own Temufy backend: the app asks for your own Worker URL.",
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
    await dryRun({ api, dir, tag: values.tag });
    return;
  }
  await carryOverShortcut({ api, dir });
  const { name, body } = releaseText({ version: values.version, temufySha: values["temufy-sha"], runNumber: process.env.GITHUB_RUN_NUMBER ?? "local" });
  await publishRelease({ api, dir, tag: values.tag, target: values.target, name, body });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
