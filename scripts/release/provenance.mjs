// What a Codemagic fallback build says it built, and the check GitHub runs before using it.
//
// Codemagic writes build-provenance.json next to its outputs: the Temufy commit, the ipa-builder
// commit, the build number and the SHA-256 of every output file. The GitHub fallback job
// downloads everything and only uses the files when all of it matches what this release run is
// building. A mismatch fails the job, so the file stays missing and nothing is published.
//
// Usage:
//   node provenance.mjs write --out <build-provenance.json> --temufy-sha <sha> --builder-sha <sha>
//        --build-number <n> <file>...
//   node provenance.mjs verify --provenance <build-provenance.json> --dir <downloads>
//        --temufy-sha <sha> --builder-sha <sha> --build-number <n> --expect <name>[,<name>...]
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const PROVENANCE_FILE = "build-provenance.json";
const SHA = /^[0-9a-f]{40}$/;
const BUILD_NUMBER = /^[1-9]\d*$/;
const SHA256 = /^[0-9a-f]{64}$/;

export async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function makeProvenance({ temufySha, builderSha, buildNumber, files }) {
  const problems = checkIdentityShape({ temufySha, builderSha, buildNumber });
  const names = files.map((file) => basename(file));
  if (files.length === 0) problems.push("no files to record");
  if (new Set(names).size !== names.length) problems.push("two files have the same name");
  if (problems.length) throw new Error(problems.join("; "));
  const hashes = {};
  for (const file of files) hashes[basename(file)] = await sha256(file);
  return { temufy_sha: temufySha, builder_sha: builderSha, build_number: String(buildNumber), files: hashes };
}

function checkIdentityShape({ temufySha, builderSha, buildNumber }) {
  const problems = [];
  if (!SHA.test(temufySha ?? "")) problems.push(`the Temufy commit ${temufySha ?? "(none)"} isn't a full SHA`);
  if (!SHA.test(builderSha ?? "")) problems.push(`the ipa-builder commit ${builderSha ?? "(none)"} isn't a full SHA`);
  if (!BUILD_NUMBER.test(String(buildNumber ?? ""))) problems.push(`the build number ${buildNumber ?? "(none)"} isn't a positive whole number`);
  return problems;
}

// Returns the problems; an empty list means the downloaded files are exactly what this run
// expects: built from the same Temufy and ipa-builder commits, with this build number, every
// expected file present with its recorded hash, and nothing else.
export async function verifyProvenance(provenance, { dir, temufySha, builderSha, buildNumber, expect }) {
  const problems = checkIdentityShape({ temufySha, builderSha, buildNumber });
  if (problems.length) return problems.map((problem) => `this run's ${problem}`);
  if (provenance === null || typeof provenance !== "object") return ["the provenance isn't an object"];
  if (provenance.temufy_sha !== temufySha) problems.push(`built from Temufy ${provenance.temufy_sha}, not ${temufySha}`);
  if (provenance.builder_sha !== builderSha) problems.push(`built by ipa-builder ${provenance.builder_sha}, not ${builderSha}`);
  if (String(provenance.build_number) !== String(buildNumber)) problems.push(`built as build ${provenance.build_number}, not ${buildNumber}`);
  const recorded = provenance.files && typeof provenance.files === "object" ? provenance.files : {};
  const present = new Set((await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name));
  present.delete(PROVENANCE_FILE);
  const expected = new Set(expect);
  for (const name of [...expected].sort()) {
    if (!(name in recorded)) problems.push(`${name} isn't in the provenance`);
    else if (!SHA256.test(recorded[name])) problems.push(`${name}'s recorded hash isn't a SHA-256`);
    if (!present.has(name)) { problems.push(`${name} wasn't downloaded`); continue; }
    if (name in recorded && (await sha256(join(dir, name))) !== recorded[name]) problems.push(`${name} doesn't match its recorded hash`);
  }
  for (const name of [...new Set([...Object.keys(recorded), ...present])].sort()) {
    if (!expected.has(name)) problems.push(`unexpected file ${name}`);
  }
  return problems;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      out: { type: "string" }, provenance: { type: "string" }, dir: { type: "string" }, expect: { type: "string" },
      "temufy-sha": { type: "string" }, "builder-sha": { type: "string" }, "build-number": { type: "string" },
    },
  });
  const identity = { temufySha: values["temufy-sha"], builderSha: values["builder-sha"], buildNumber: values["build-number"] };
  if (command === "write") {
    const provenance = await makeProvenance({ ...identity, files: positionals.map((file) => resolve(file)) });
    await writeFile(values.out, `${JSON.stringify(provenance, null, 2)}\n`);
    console.log(`Recorded ${Object.keys(provenance.files).join(", ")} for Temufy ${identity.temufySha}, build ${identity.buildNumber}.`);
    return;
  }
  if (command === "verify") {
    const provenance = JSON.parse(await readFile(values.provenance, "utf8"));
    const expect = (values.expect ?? "").split(",").filter(Boolean);
    const problems = await verifyProvenance(provenance, { ...identity, dir: values.dir, expect });
    if (problems.length) {
      for (const problem of problems) console.log(`::error::Codemagic build: ${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Codemagic build verified: ${expect.join(", ")} from Temufy ${identity.temufySha}, ipa-builder ${identity.builderSha}, build ${identity.buildNumber}.`);
    return;
  }
  throw new Error("usage: provenance.mjs write|verify ...");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
