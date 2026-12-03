import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function readIdentity(document, runId, attempt) {
  const identity = JSON.parse(document);
  const number = /^[1-9]\d*$/u;
  if (!identity || !number.test(runId ?? "") || !number.test(attempt ?? "") ||
      identity.runId !== runId || identity.attempt !== attempt) {
    throw new Error("Missing identity from this workflow run and attempt");
  }
  if (typeof identity.sha !== "string" || !/^[0-9a-f]{40}$/u.test(identity.sha) ||
      typeof identity.version !== "string" || !/^\d+\.\d+\.\d+$/u.test(identity.version) ||
      identity.sha.trim() !== identity.sha || identity.version.trim() !== identity.version) {
    throw new Error("Invalid Hamstr commit or version in the resolver artifact");
  }
  return { sha: identity.sha, version: identity.version };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { sha, version } = readIdentity(await readFile(process.argv[2], "utf8"),
      process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT);
    await appendFile(process.env.GITHUB_OUTPUT, `sha=${sha}\nversion=${version}\n`);
    console.log(`Resolved Hamstr ${version} from ${sha} for this run attempt.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
