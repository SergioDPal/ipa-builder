// Runs one Codemagic build for the release and downloads what it produced (Codemagic REST API v3,
// https://codemagic.io/api/v3/schema). Used only by the fallback jobs in release-build.yml, after
// runner-check.mjs decided GitHub never gave the macOS job a runner.
//
//   node codemagic.mjs run --workflow <codemagic.yaml workflow> --branch <ipa-builder branch>
//        --temufy-sha <sha> --build-number <n> --out <dir> --id-file <file> [--timeout-minutes 120]
//   node codemagic.mjs cancel --id-file <file>
//
// `run` starts the build with TEMUFY_SHA and BUILD_NUMBER as environment variables, writes its id to
// --id-file (so a cancelled GitHub run can cancel it), waits for it to finish and downloads every
// artifact into --out. It doesn't trust them: provenance.mjs verify does that next.
// Env: CODEMAGIC_API_TOKEN (never printed or sent anywhere but codemagic.io), CODEMAGIC_APP_ID.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// The v3 API is served from codemagic.io (the schema's `servers`), not the legacy api.codemagic.io.
export const API = "https://codemagic.io/api/v3";
export const RUNNING = new Set(["initializing", "queued", "waiting", "preparing", "fetching", "testing", "building", "publishing", "finishing"]);
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ID = /^[0-9a-f]{24}$/;

export function client({ token, fetchImpl = fetch }) {
  if (!token) throw new Error("CODEMAGIC_API_TOKEN isn't set");
  const call = async (method, path, body) => {
    const response = await fetchImpl(`${API}${path}`, {
      method,
      headers: { "x-auth-token": token, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Codemagic ${method} ${path}: HTTP ${response.status}${detail ? ` ${detail.slice(0, 300)}` : ""}`);
    }
    return response.status === 204 ? null : response.json();
  };
  return {
    start: async ({ appId, workflow, branch, variables }) => {
      const body = await call("POST", `/apps/${encodeURIComponent(appId)}/builds`, { workflow_id: workflow, branch, environment: { variables } });
      const id = body?.data?.id;
      if (!ID.test(id ?? "")) throw new Error(`Codemagic didn't return a build id (got ${JSON.stringify(id)})`);
      return id;
    },
    get: async (id) => (await call("GET", `/builds/${id}`)).data,
    cancel: async (id) => call("POST", `/builds/${id}/cancel`),
  };
}

export async function waitForBuild(api, id, { timeoutMs, intervalMs = 30_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, log = console.log }) {
  const deadline = now() + timeoutMs;
  let last;
  for (;;) {
    const build = await api.get(id);
    if (build.status !== last) log(`Codemagic build ${id}: ${build.status}`);
    last = build.status;
    if (build.status === "finished") return build;
    if (!RUNNING.has(build.status)) throw new Error(`Codemagic build ${id} ended as ${build.status}`);
    if (now() >= deadline) {
      await api.cancel(id).catch(() => {});
      throw new Error(`Codemagic build ${id} didn't finish in time (still ${build.status}); cancelled it`);
    }
    await sleep(intervalMs);
  }
}

// Downloads every artifact through its short-lived URL. The API token is never sent there.
export async function downloadArtifacts(build, out, { fetchImpl = fetch, log = console.log } = {}) {
  const artifacts = build.artifacts ?? [];
  if (artifacts.length === 0) throw new Error(`Codemagic build ${build.id} has no artifacts`);
  await mkdir(out, { recursive: true });
  const names = new Set();
  for (const artifact of artifacts) {
    const { name, short_lived_download_url: url } = artifact;
    if (!SAFE_NAME.test(name ?? "")) throw new Error(`unexpected artifact name ${JSON.stringify(name)}`);
    if (names.has(name)) throw new Error(`two artifacts are named ${name}`);
    names.add(name);
    if (!/^https:\/\//.test(url ?? "")) throw new Error(`${name} has no https download URL`);
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`downloading ${name}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (Number.isInteger(artifact.size_in_bytes) && artifact.size_in_bytes !== bytes.length) {
      throw new Error(`${name} is ${bytes.length} bytes, Codemagic listed ${artifact.size_in_bytes}`);
    }
    await writeFile(join(out, name), bytes);
    log(`Downloaded ${name} (${bytes.length} bytes).`);
  }
  return [...names].sort();
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      workflow: { type: "string" }, branch: { type: "string" }, "temufy-sha": { type: "string" }, "build-number": { type: "string" },
      out: { type: "string" }, "id-file": { type: "string" }, "timeout-minutes": { type: "string", default: "120" },
    },
  });
  const api = client({ token: process.env.CODEMAGIC_API_TOKEN });
  if (command === "cancel") {
    const id = (await readFile(values["id-file"], "utf8").catch(() => "")).trim();
    if (!ID.test(id)) return console.log("No Codemagic build was started: nothing to cancel.");
    const build = await api.get(id);
    if (!RUNNING.has(build.status)) return console.log(`Codemagic build ${id} already ${build.status}.`);
    await api.cancel(id);
    return console.log(`Cancelled Codemagic build ${id}.`);
  }
  if (command !== "run") throw new Error("usage: codemagic.mjs run|cancel ...");
  const appId = process.env.CODEMAGIC_APP_ID;
  if (!appId) throw new Error("CODEMAGIC_APP_ID isn't set");
  for (const key of ["workflow", "branch", "temufy-sha", "build-number", "out", "id-file"]) {
    if (!values[key]) throw new Error(`--${key} is required`);
  }
  const id = await api.start({
    appId, workflow: values.workflow, branch: values.branch,
    variables: { TEMUFY_SHA: values["temufy-sha"], BUILD_NUMBER: values["build-number"] },
  });
  await writeFile(values["id-file"], `${id}\n`);
  console.log(`Started Codemagic build ${id} (${values.workflow} on ${values.branch}): https://codemagic.io/app/${appId}/build/${id}`);
  const build = await waitForBuild(api, id, { timeoutMs: Number(values["timeout-minutes"]) * 60_000 });
  await downloadArtifacts(build, values.out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
