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

// Requests that may be retried: reading a build's status. Starting a build is never retried,
// because a request whose answer was lost may still have started one.
const TRANSIENT_STATUS = (status) => status === 429 || status >= 500;
export const REQUEST_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

export class CodemagicError extends Error {
  constructor(message, { transient = false } = {}) {
    super(message);
    this.transient = transient;
  }
}

// Network errors and timeouts become a CodemagicError without the request's URL or headers.
async function send(fetchImpl, url, init, label, timeoutMs) {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const reason = error?.name === "TimeoutError" || error?.name === "AbortError" ? `no answer within ${timeoutMs / 1000} s` : "network error";
    throw new CodemagicError(`${label}: ${reason}`, { transient: true });
  }
}

export function client({ token, fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  if (!token) throw new Error("CODEMAGIC_API_TOKEN isn't set");
  const call = async (method, path, body) => {
    const label = `Codemagic ${method} ${path}`;
    const response = await send(fetchImpl, `${API}${path}`, {
      method,
      headers: { "x-auth-token": token, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }, label, timeoutMs);
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new CodemagicError(`${label}: HTTP ${response.status}${detail ? ` ${detail.slice(0, 300)}` : ""}`, { transient: TRANSIENT_STATUS(response.status) });
    }
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new CodemagicError(`${label}: the answer wasn't JSON`, { transient: true });
    }
  };
  return {
    start: async ({ appId, workflow, branch, variables }) => {
      let body;
      try {
        body = await call("POST", `/apps/${encodeURIComponent(appId)}/builds`, { workflow_id: workflow, branch, environment: { variables } });
      } catch (error) {
        // Not retried: if the answer was lost, a build may already be running.
        if (error.transient) error.message += "; a build may have started anyway, so check Codemagic before running this again";
        throw error;
      }
      const id = body?.data?.id;
      if (!ID.test(id ?? "")) throw new Error(`Codemagic didn't return a build id (got ${JSON.stringify(id)})`);
      return id;
    },
    get: async (id) => (await call("GET", `/builds/${id}`)).data,
    cancel: async (id) => call("POST", `/builds/${id}/cancel`),
  };
}

// Best effort; reports what actually happened instead of assuming the build was cancelled.
export async function tryCancel(api, id) {
  try {
    await api.cancel(id);
    return `cancelled Codemagic build ${id}`;
  } catch (error) {
    return `could not cancel Codemagic build ${id} (${error.message}); cancel it in Codemagic`;
  }
}

// Polls until the build finishes. Transient status-read failures (network errors, timeouts, 429,
// 5xx) are retried with growing pauses, up to maxFailures in a row; the overall deadline still
// applies. If monitoring gives up or the deadline passes, the build is cancelled (best effort).
export async function waitForBuild(api, id, {
  timeoutMs, intervalMs = 30_000, maxFailures = 5, backoffMs = (n) => Math.min(60_000, 5_000 * 2 ** (n - 1)),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, log = console.log,
}) {
  const deadline = now() + timeoutMs;
  let last;
  let failures = 0;
  for (;;) {
    let build;
    try {
      build = await api.get(id);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (!error.transient || failures >= maxFailures) {
        throw new Error(`stopped watching Codemagic build ${id} after ${failures} failed status check(s): ${error.message}; ${await tryCancel(api, id)}`);
      }
      log(`Codemagic status check failed (${error.message}); retrying (${failures}/${maxFailures - 1}).`);
    }
    if (build) {
      if (build.status !== last) log(`Codemagic build ${id}: ${build.status}`);
      last = build.status;
      if (build.status === "finished") return build;
      if (!RUNNING.has(build.status)) throw new Error(`Codemagic build ${id} ended as ${build.status}`);
    }
    if (now() >= deadline) {
      throw new Error(`Codemagic build ${id} didn't finish in time (last seen ${last ?? "unknown"}); ${await tryCancel(api, id)}`);
    }
    await sleep(build ? intervalMs : backoffMs(failures));
  }
}

// Downloads every artifact through its short-lived URL. The API token is never sent there.
// The URL is signed, so it never appears in a message: errors only name the artifact.
async function download(fetchImpl, url, name, timeoutMs) {
  const response = await send(fetchImpl, url, {}, `downloading ${name}`, timeoutMs);
  if (!response.ok) throw new CodemagicError(`downloading ${name}: HTTP ${response.status}`, { transient: TRANSIENT_STATUS(response.status) });
  try {
    return Buffer.from(await response.arrayBuffer());
  } catch {
    throw new CodemagicError(`downloading ${name}: the download broke off or took longer than ${timeoutMs / 60_000} min`, { transient: true });
  }
}

export async function downloadArtifacts(build, out, {
  fetchImpl = fetch, log = console.log, timeoutMs = DOWNLOAD_TIMEOUT_MS, attempts = 3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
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
    let bytes;
    for (let attempt = 1; ; attempt++) {
      try {
        bytes = await download(fetchImpl, url, name, timeoutMs);
        break;
      } catch (error) {
        if (!error.transient || attempt >= attempts) throw error;
        log(`${error.message}; retrying (${attempt}/${attempts - 1}).`);
        await sleep(5_000 * attempt);
      }
    }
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
    const outcome = await tryCancel(api, id);
    console.log(`${outcome[0].toUpperCase()}${outcome.slice(1)}.`);
    if (outcome.startsWith("could not")) process.exitCode = 1;
    return;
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
