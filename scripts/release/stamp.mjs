// Ties every release file to the run attempt that built it, so a release (or the pull request dry
// run) is never assembled from mixed builds.
//
// Re-run policy: a release is assembled only from files built in the current attempt of the run,
// from the Temufy commit and build number that attempt resolved. Re-running only the failed jobs
// (or only the publish job) leaves earlier attempts' files in the run; they're refused, so the
// run fails closed. To retry, use "Re-run all jobs" (everything is built again, including one
// EAS build) or start a new run. A published release is never changed either way (publish.mjs).
//
// Each build job writes a stamp next to its artifact (uploaded as stamp-<artifact name>): the
// artifact name, the run id and attempt, the Temufy commit, the build number and the SHA-256 of
// each file. The assembling job checks every downloaded file against exactly one stamp of this
// attempt with a matching hash. A file without a stamp, a stamp from another attempt, commit or
// build number, or a file whose hash doesn't match (an older upload of the same name) all fail.
//
// Usage:
//   node stamp.mjs write --artifact <name> --out <stamp dir> --temufy-sha <sha> --build-number <n> <file>...
//   node stamp.mjs verify --stamps <dir> --temufy-sha <sha> --build-number <n> <dir with files>...
// Env: GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT (the current attempt).
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { sha256 } from "./provenance.mjs";

const SHA = /^[0-9a-f]{40}$/;
const POSITIVE = /^[1-9]\d*$/;
const ARTIFACT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function identityProblems({ runId, attempt, temufySha, buildNumber }) {
  const problems = [];
  if (!POSITIVE.test(String(runId ?? ""))) problems.push(`the run id ${runId ?? "(none)"} isn't a positive number`);
  if (!POSITIVE.test(String(attempt ?? ""))) problems.push(`the run attempt ${attempt ?? "(none)"} isn't a positive number`);
  if (!SHA.test(temufySha ?? "")) problems.push(`the Temufy commit ${temufySha ?? "(none)"} isn't a full SHA`);
  if (!POSITIVE.test(String(buildNumber ?? ""))) problems.push(`the build number ${buildNumber ?? "(none)"} isn't a positive whole number`);
  return problems;
}

export async function makeStamp({ artifact, runId, attempt, temufySha, buildNumber, files }) {
  const problems = identityProblems({ runId, attempt, temufySha, buildNumber });
  if (!ARTIFACT.test(artifact ?? "")) problems.push(`the artifact name ${artifact ?? "(none)"} isn't valid`);
  if (files.length === 0) problems.push("no files to stamp");
  if (new Set(files.map((file) => basename(file))).size !== files.length) problems.push("two files have the same name");
  if (problems.length) throw new Error(problems.join("; "));
  const hashes = {};
  for (const file of files) hashes[basename(file)] = await sha256(file);
  return { artifact, run_id: String(runId), run_attempt: String(attempt), temufy_sha: temufySha, build_number: String(buildNumber), files: hashes };
}

async function listFiles(dirs) {
  const files = new Map();
  const problems = [];
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)));
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (files.has(entry.name)) problems.push(`${entry.name} was downloaded twice`);
      else files.set(entry.name, join(dir, entry.name));
    }
  }
  return { files, problems };
}

// Returns the problems; empty means every downloaded file belongs to this attempt's builds.
// Missing files aren't reported here: publish.mjs refuses an incomplete release, and the dry run
// lists what's missing.
export async function verifyStamps(stamps, fileDirs, { runId, attempt, temufySha, buildNumber }) {
  const problems = identityProblems({ runId, attempt, temufySha, buildNumber }).map((p) => `this run's ${p}`);
  if (problems.length) return problems;
  const { files, problems: listing } = await listFiles(fileDirs);
  problems.push(...listing);
  const owner = new Map();
  const artifacts = new Set();
  for (const stamp of stamps) {
    const label = `stamp ${stamp?.artifact ?? "(unnamed)"}`;
    if (artifacts.has(stamp?.artifact)) problems.push(`${label} appears twice`);
    artifacts.add(stamp?.artifact);
    if (String(stamp?.run_id) !== String(runId)) problems.push(`${label} is from run ${stamp?.run_id}, not ${runId}`);
    if (String(stamp?.run_attempt) !== String(attempt)) {
      problems.push(`${label} is from attempt ${stamp?.run_attempt}, not ${attempt}: use "Re-run all jobs" or start a new run`);
    }
    if (stamp?.temufy_sha !== temufySha) problems.push(`${label} was built from Temufy ${stamp?.temufy_sha}, not ${temufySha}`);
    if (String(stamp?.build_number) !== String(buildNumber)) problems.push(`${label} was built as build ${stamp?.build_number}, not ${buildNumber}`);
    for (const name of Object.keys(stamp?.files ?? {})) {
      if (owner.has(name)) problems.push(`${name} is claimed by both ${owner.get(name)} and ${stamp.artifact}`);
      else owner.set(name, stamp.artifact);
    }
  }
  for (const [name, path] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    const artifact = owner.get(name);
    if (!artifact) { problems.push(`${name} has no stamp from this run`); continue; }
    const stamp = stamps.find((s) => s.artifact === artifact);
    if ((await sha256(path)) !== stamp.files[name]) problems.push(`${name} isn't the file ${artifact} stamped (an older upload?)`);
  }
  return problems;
}

async function readStamps(dir) {
  const entries = await readdir(dir).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)));
  const stamps = [];
  for (const name of entries.filter((n) => n.endsWith(".stamp.json")).sort()) stamps.push(JSON.parse(await readFile(join(dir, name), "utf8")));
  return stamps;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { artifact: { type: "string" }, out: { type: "string" }, stamps: { type: "string" }, "temufy-sha": { type: "string" }, "build-number": { type: "string" } },
  });
  const identity = { runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, temufySha: values["temufy-sha"], buildNumber: values["build-number"] };
  if (command === "write") {
    const stamp = await makeStamp({ ...identity, artifact: values.artifact, files: positionals.map((f) => resolve(f)) });
    await mkdir(values.out, { recursive: true });
    await writeFile(join(values.out, `${stamp.artifact}.stamp.json`), `${JSON.stringify(stamp, null, 2)}\n`);
    console.log(`Stamped ${stamp.artifact} (${Object.keys(stamp.files).join(", ")}) for run ${identity.runId} attempt ${identity.attempt}.`);
    return;
  }
  if (command === "verify") {
    const problems = await verifyStamps(await readStamps(values.stamps), positionals, identity);
    if (problems.length) {
      for (const problem of problems) console.log(`::error::${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Every downloaded file was built in run ${identity.runId} attempt ${identity.attempt} from Temufy ${identity.temufySha}, build ${identity.buildNumber}.`);
    return;
  }
  throw new Error("usage: stamp.mjs write|verify ...");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
