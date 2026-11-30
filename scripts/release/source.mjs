// Builds source.json, the SideStore/AltStore source for Temufy, for one release.
//
// SideStore reads AltStore's source format (https://faq.altstore.io/developers/make-a-source).
// Everything app-specific comes from the built Temufy.ipa (ios-info.sh reads its Info.plist and
// entitlements on the macOS runner), because AltStore checks the listed permissions against the
// downloaded .ipa. URLs point at this release's tag, not "latest", so a listed version always
// downloads the file it describes; the source itself is still reached via releases/latest/download.
//
// Usage: node scripts/release/source.mjs --info <ios-info.json> --ipa <Temufy.ipa> --tag <tag> --out <source.json>
// Env: GITHUB_REPOSITORY (owner/repo).
import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const ICON_ASSET = "Temufy-icon.png";
export const IPA_ASSET = "Temufy.ipa";

const DESCRIPTION = "Temufy is a music player for your own music library, stored on your own Cloudflare account. Set it up with Temufy Setup on a computer, then connect this app to your own Worker.";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = (value) => typeof value === "string" && value.trim().length > 0;
const PRIVACY_KEY = /^NS[A-Za-z]+UsageDescription$/;

// Checks what ios-info.sh produced from the app's Info.plist.
export function validateInfo(info) {
  const problems = [];
  if (!isObject(info)) return ["the iOS app info isn't an object"];
  for (const key of ["name", "bundleIdentifier", "version", "buildVersion"]) {
    if (!nonEmpty(info[key])) problems.push(`${key} is missing`);
  }
  if (nonEmpty(info.bundleIdentifier) && !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(info.bundleIdentifier)) problems.push("bundleIdentifier isn't a bundle ID");
  if (info.minOSVersion !== undefined && info.minOSVersion !== null && !/^\d+(\.\d+){0,2}$/.test(String(info.minOSVersion))) problems.push("minOSVersion isn't a version");
  if (!Array.isArray(info.entitlements) || !info.entitlements.every(nonEmpty)) problems.push("entitlements must be a list of names");
  if (!isObject(info.privacy)) problems.push("privacy must be an object");
  else {
    for (const [key, text] of Object.entries(info.privacy)) {
      if (!PRIVACY_KEY.test(key)) problems.push(`privacy key ${key} isn't a usage description`);
      if (!nonEmpty(text)) problems.push(`privacy ${key} has no text`);
    }
  }
  return problems;
}

export function buildSource({ info, ipaSize, tag, repository, date }) {
  const problems = validateInfo(info);
  if (problems.length > 0) throw new Error(`Can't build source.json: ${problems.join("; ")}.`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("GITHUB_REPOSITORY must be owner/repo.");
  if (!nonEmpty(tag)) throw new Error("A release tag is required.");
  const base = `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}`;
  const iconURL = `${base}/${ICON_ASSET}`;
  const version = {
    version: info.version,
    buildVersion: info.buildVersion,
    date,
    size: ipaSize,
    downloadURL: `${base}/${IPA_ASSET}`,
    ...(info.minOSVersion ? { minOSVersion: String(info.minOSVersion) } : {}),
  };
  return {
    name: "Temufy",
    subtitle: "Your own music, on your own server",
    description: DESCRIPTION,
    iconURL,
    website: `https://github.com/${repository}`,
    apps: [{
      name: info.name,
      bundleIdentifier: info.bundleIdentifier,
      developerName: "SergioDPal",
      subtitle: "Your own music, on your own server",
      localizedDescription: DESCRIPTION,
      iconURL,
      category: "entertainment",
      versions: [version],
      appPermissions: { entitlements: [...info.entitlements], privacy: { ...info.privacy } },
    }],
    news: [],
  };
}

// The fields AltStore's documentation lists as required, with their formats.
export function validateSource(source) {
  const problems = [];
  const https = (value) => typeof value === "string" && value.startsWith("https://");
  if (!isObject(source)) return ["the source isn't an object"];
  if (!nonEmpty(source.name)) problems.push("source name is missing");
  if (!Array.isArray(source.apps) || source.apps.length === 0) return [...problems, "the source has no apps"];
  for (const app of source.apps) {
    for (const key of ["name", "bundleIdentifier", "developerName", "localizedDescription"]) {
      if (!nonEmpty(app[key])) problems.push(`app ${key} is missing`);
    }
    if (!https(app.iconURL)) problems.push("app iconURL must be an https URL");
    if (!isObject(app.appPermissions) || !Array.isArray(app.appPermissions.entitlements) || !isObject(app.appPermissions.privacy)) {
      problems.push("app appPermissions must have entitlements (list) and privacy (object)");
    }
    if (!Array.isArray(app.versions) || app.versions.length === 0) {
      problems.push("app has no versions");
      continue;
    }
    for (const version of app.versions) {
      for (const key of ["version", "buildVersion"]) if (!nonEmpty(version[key])) problems.push(`version ${key} is missing`);
      if (!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(version.date ?? "")) problems.push("version date must be ISO 8601");
      if (!Number.isSafeInteger(version.size) || version.size <= 0) problems.push("version size must be a positive number of bytes");
      if (!https(version.downloadURL)) problems.push("version downloadURL must be an https URL");
    }
  }
  return problems;
}

async function main() {
  const { values } = parseArgs({ options: { info: { type: "string" }, ipa: { type: "string" }, tag: { type: "string" }, out: { type: "string" } } });
  for (const key of ["info", "ipa", "tag", "out"]) if (!values[key]) throw new Error(`--${key} is required.`);
  const info = JSON.parse(await readFile(values.info, "utf8"));
  const { size } = await stat(values.ipa);
  const source = buildSource({ info, ipaSize: size, tag: values.tag, repository: process.env.GITHUB_REPOSITORY, date: new Date().toISOString().slice(0, 10) });
  const problems = validateSource(source);
  if (problems.length > 0) throw new Error(`source.json isn't valid: ${problems.join("; ")}.`);
  await writeFile(values.out, `${JSON.stringify(source, null, 2)}\n`);
  const [app] = source.apps;
  console.log(`source.json: ${app.bundleIdentifier} ${app.versions[0].version} (${app.versions[0].buildVersion}), ${size} bytes, ${app.appPermissions.entitlements.length} entitlements, ${Object.keys(app.appPermissions.privacy).length} privacy descriptions.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
