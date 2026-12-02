// Decides whether the Codemagic fallback may build a file a GitHub macOS job was meant to build.
//
// The fallback is for one situation only: GitHub never gave the job a hosted runner. GitHub then
// cancels it after about 15 minutes with zero steps, no runner and the annotation "The job was
// not acquired by Runner of type hosted even after multiple attempts". Anything else (the job
// succeeded, failed, timed out, or was cancelled by a person) means no fallback: if the file is
// missing, the release isn't published. A cancelled run never gets here: the fallback jobs only
// run when the workflow wasn't cancelled.
//
// Usage: node runner-check.mjs --job "<job name>"
// Env: GITHUB_TOKEN (actions: read, checks: read), GITHUB_REPOSITORY, GITHUB_RUN_ID,
//      GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT. Writes `needed=true|false` to GITHUB_OUTPUT.
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const NOT_ACQUIRED = "was not acquired by Runner";

// Jobs of a reusable workflow are listed as "<caller job> / <job>"; matrix jobs with their matrix
// name in parentheses. Exactly one job must match.
export function findJob(jobs, name) {
  const matches = jobs.filter((job) => job.name === name || job.name.endsWith(` / ${name}`));
  if (matches.length !== 1) throw new Error(`expected one job named "${name}", found ${matches.length}`);
  return matches[0];
}

export function decide(job, annotations) {
  if (job.status !== "completed") return { needed: false, reason: `the GitHub job is still ${job.status}` };
  if (job.conclusion === "success") return { needed: false, reason: "the GitHub job built it" };
  if (job.conclusion !== "cancelled") return { needed: false, reason: `the GitHub job ended as ${job.conclusion}, not for lack of a runner` };
  const ranSteps = (job.steps ?? []).length > 0;
  const hadRunner = Boolean(job.runner_id) || Boolean(job.runner_name);
  const notAcquired = annotations.some((annotation) => String(annotation.message ?? "").includes(NOT_ACQUIRED));
  if (ranSteps || hadRunner) return { needed: false, reason: "the GitHub job had a runner and was cancelled while running" };
  if (!notAcquired) return { needed: false, reason: "the GitHub job was cancelled before it started, but not because no runner was available" };
  return { needed: true, reason: "GitHub never assigned a runner to the job" };
}

async function github(path, token) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (!response.ok) throw new Error(`GitHub API ${path}: HTTP ${response.status}`);
  return response.json();
}

export async function check({ name, token, repository, runId, attempt, api = github }) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const body = await api(`/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`, token);
    jobs.push(...body.jobs);
    if (body.jobs.length < 100) break;
  }
  const job = findJob(jobs, name);
  const annotations = job.conclusion === "cancelled" ? await api(`/repos/${repository}/check-runs/${job.id}/annotations?per_page=100`, token) : [];
  return { job, ...decide(job, annotations) };
}

async function main() {
  const { values } = parseArgs({ options: { job: { type: "string" } } });
  const env = process.env;
  for (const key of ["GITHUB_TOKEN", "GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "GITHUB_OUTPUT"]) {
    if (!env[key]) throw new Error(`${key} isn't set`);
  }
  const { job, needed, reason } = await check({
    name: values.job, token: env.GITHUB_TOKEN, repository: env.GITHUB_REPOSITORY, runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
  });
  console.log(`${job.name}: ${needed ? "Codemagic fallback needed" : "no Codemagic fallback"} (${reason}).`);
  await appendFile(env.GITHUB_OUTPUT, `needed=${needed}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
