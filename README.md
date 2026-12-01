<div align="center">

# 📦 ipa-builder

### Build unsigned iOS `.ipa` files in the cloud — no Mac, no $99/year Apple account.

*[Leer en español →](README.es.md)*

[![GitHub Actions](https://img.shields.io/badge/GitHub%20Actions-2088FF.svg?style=for-the-badge&logo=githubactions&logoColor=white)](.github/workflows/build-ipa.yml)
[![macOS Runner](https://img.shields.io/badge/macOS%20Runner-000000.svg?style=for-the-badge&logo=apple&logoColor=white)](#-how-it-works)
[![Expo](https://img.shields.io/badge/Expo%20%2F%20React%20Native-000020.svg?style=for-the-badge&logo=expo&logoColor=white)](#-requirements)
[![Xcode](https://img.shields.io/badge/xcodebuild-147EFB.svg?style=for-the-badge&logo=xcode&logoColor=white)](#-how-it-works)
[![License: MIT](https://img.shields.io/badge/License-MIT-3DA639.svg?style=for-the-badge)](LICENSE)

</div>

---

## The problem

You built an iOS app with Expo or React Native. You want it on your own
iPhone. Apple's answer: buy a Mac, or pay **$99/year** for a developer
account — just to install your own app on your own device.

Sideloadly and AltStore solve the *signing* half of that for free, using
your everyday Apple ID. But they still need a compiled `.ipa` to sign, and
compiling an iOS app has always meant Xcode, which has always meant a Mac.

**`ipa-builder` removes the Mac.** It compiles your `.ipa` on GitHub's free
macOS runners — no local Xcode, no Apple Developer Program, no signing step
on your side at all.

<div align="center">

| Without ipa-builder | With ipa-builder |
|---|---|
| 🖥️ Own or rent a Mac | ☁️ GitHub Actions macOS runner |
| 💳 $99/year Apple Developer account | 🆓 Free Apple ID (via Sideloadly/AltStore) |
| 🛠️ Install & configure Xcode | ⚡ `gh workflow run` and wait ~10-15 min |

</div>

---

## ⚙️ How it works

The whole pipeline is one `workflow_dispatch` job — you trigger it, it checks
out *your* app in a separate repo, builds it unsigned, and hands you back an
artifact.

```mermaid
flowchart LR
    A["👤 You\ngh workflow run"] --> B["🔀 GitHub Actions\nworkflow_dispatch"]
    B --> C["📥 Checkout target repo\n(cross-repo token)"]
    C --> D["🍎 macOS runner\nselect Xcode"]
    D --> E["📦 npm install\nexpo prebuild\npod install"]
    E --> F["🔨 xcodebuild\nCODE_SIGNING_ALLOWED=NO"]
    F --> G["🗜️ Package .ipa\n(unsigned)"]
    G --> H["⬆️ Upload artifact\n14-day retention"]
    H --> I["📲 Sideloadly / AltStore\nsigns with your free Apple ID"]
    I --> J["✅ On your iPhone"]

    style A fill:#1f2937,stroke:#4b5563,color:#fff
    style B fill:#2088FF,stroke:#0969da,color:#fff
    style D fill:#000000,stroke:#4b5563,color:#fff
    style F fill:#147EFB,stroke:#0969da,color:#fff
    style I fill:#3DA639,stroke:#2c7a2c,color:#fff
    style J fill:#1f2937,stroke:#4b5563,color:#fff
```

Every build step runs the real toolchain — `npx expo prebuild`, CocoaPods,
`xcodebuild` with code signing explicitly disabled — so what comes out is a
genuine unsigned build artifact, not a workaround. The full job definition
is one readable file: [`.github/workflows/build-ipa.yml`](.github/workflows/build-ipa.yml).

---

## 📋 Requirements

- A GitHub account with the [`gh` CLI](https://cli.github.com/) installed and authenticated (`gh auth login`).
- An Expo/React Native project in a GitHub repo (yours or one you have access to), with `app.json` configured (`ios.bundleIdentifier` set).
- Fork this repo (or copy it) to your own account.

## 🔑 One-time setup

The workflow needs permission to read the repo you want to build (even if
private) using its own token — the default `GITHUB_TOKEN` only has access to
the repo the workflow itself lives in.

1. Go to [github.com/settings/tokens?type=beta](https://github.com/settings/tokens?type=beta) → **Generate new token** (fine-grained).
2. Name it, e.g. `ipa-builder-checkout`.
3. Under **Repository access** → **Only select repositories**, check the repos you want to build.
4. Under **Permissions → Repository permissions**, set **Contents: Read-only**. Nothing else needed.
5. Generate the token and copy it (shown once).
6. In your terminal, inside your copy of this repo:

   ```bash
   gh secret set CROSS_REPO_TOKEN --repo YOUR-USERNAME/ipa-builder
   ```

## 🚀 Usage

```bash
gh workflow run build-ipa.yml --repo YOUR-USERNAME/ipa-builder \
  -f repo=YOUR-USERNAME/your-app \
  -f ref=main \
  -f app_dir=. \
  -f ipa_name=my-app-unsigned
```

| Input | Meaning |
|---|---|
| `repo` | `owner/name` of the repo containing the app you want to build |
| `ref` | Branch, tag, or commit (defaults to `main`) |
| `app_dir` | Folder with `package.json`/`app.json` (`.` if repo root) |
| `ipa_name` | Name for the resulting `.ipa` |

Prefer clicking? Go to the **Actions** tab of your copy of this repo →
**Build unsigned iOS IPA** → **Run workflow**, and fill in the same fields.

When it finishes (~10-15 min), open that run → **Artifacts** → download the `.ipa`.

## 📦 Temufy public releases

Temufy's setup wizard links to `releases/latest/download/<file>` here, so every public release
has the same fixed file names and always contains all of them.

| Workflow | What it does |
|---|---|
| `release-build.yml` | Shared, read-only build. Resolves the Temufy ref **once** to a full commit SHA and builds every platform from it. |
| `release.yml` | **Actions → Release → Run workflow** (or `gh workflow run release.yml --repo SergioDPal/ipa-builder -f ref=main`). Only the owner, only from `main`. Builds, then publishes. |
| `release-check.yml` | Pull requests that touch the release: tests, a full build and a dry run. It can't publish. |

- **Publishing is all or nothing.** `scripts/release/publish.mjs` creates a draft, uploads every
  file, checks names and sizes on GitHub, publishes it as the latest release, and reads the
  release back to confirm what happened. A failure before publishing leaves an unpublished draft
  and the previous latest release keeps serving downloads. If the publish request itself fails or
  its answer is lost, the run reports one of: published after all (success), still a draft
  (nothing changed), or **unknown** (GitHub couldn't be read back: check the Releases page). A
  re-run of the same run replaces its own unfinished draft, or confirms the release if an earlier
  attempt already published it. A published release is never deleted or changed.
- **Newest wins, by run number.** Tags look like `v<app version>-<run number>`, and the release
  notes record the full Temufy commit. The release workflow runs one at a time across all refs,
  and a run older than the newest published release refuses to publish, so a slow old run can't
  replace a newer release.
- **Every release needs a higher Temufy version.** SideStore only offers an update when the
  app's version (`x.y.z`, the `version` in Temufy's `app.json`) is higher than the installed one;
  a higher build number alone isn't offered on its stable channel. So before each release, raise
  `version` in Temufy's `app.json` (for example `1.0.0` → `1.0.1`), even when only another
  platform changed. A run whose version isn't higher than every published release refuses to
  publish, and the pull request dry run reports when that would happen. The iOS build number
  (`CFBundleVersion`) is the release run's number: higher for each new run, the same on a re-run.
- **Going back to an older release** is a separate, manual operation: on the Releases page, edit
  the older release and tick **Set as the latest release**. SideStore won't offer it to iPhones
  that already have a newer version. To ship older Temufy code as a new release instead, build it
  from a Temufy branch whose `app.json` has a higher version than any published release.
- **SideStore source (`source.json`):** built in the publish step from the details of the built
  app (`scripts/release/ios-info.sh` reads its `Info.plist` and entitlements on the macOS runner),
  in AltStore's source format, which SideStore reads. It links to this release's own `Temufy.ipa`
  and `Temufy-icon.png` (Temufy's app icon), and `scripts/release/source.mjs` validates it before
  anything is published. iPhone users add `releases/latest/download/source.json` in SideStore once.
- **Every file, every time:** a release has `Temufy.ipa`, `Temufy.apk`, `source.json`,
  `Temufy-icon.png` and the four desktop apps, or it isn't published. The pull request dry run
  reports anything missing (the APK, unless the pull request has the `eas-build` label).
- **Temufy Setup (desktop):** built with Temufy's `npm run dist` on each system's own runner,
  because the bundled Wrangler installs a `workerd` binary for the machine it's installed on:
  `Temufy-Setup-Windows.exe` (Windows), `Temufy-Setup-macOS-arm64.dmg` (Apple Silicon,
  `macos-latest`), `Temufy-Setup-macOS-x64.dmg` (Intel, `macos-15-intel`, which GitHub supports
  until August 2027) and `Temufy-Setup-Linux.AppImage`. Unsigned, as Temufy's `desktop/README.md`
  describes. Each job checks its chip, the packaged app for private files (the build itself also
  refuses them) and for the personal Worker URL; the Linux job also runs Temufy's packaging tests
  and starts the AppImage until the wizard answers. Starting the Windows and macOS apps is
  checked by hand.
- **No Worker URL:** public builds are for people running their own Temufy backend, so
  `scripts/release/public-build-check.sh` checks that no URL is configured before building and
  searches every built app (`.ipa` and `.apk`) for the personal URL from the repo variable. The
  personal build with that URL is still `build-ipa.yml`.
- **Android (`Temufy.apk`)** is built on EAS from GitHub Actions with Temufy's `release` profile
  (an internal `.apk` with a new `versionCode` every build), using the `EXPO_TOKEN` secret and a
  pinned `eas-cli`. It keeps the EAS signing key, so it installs over earlier EAS-built Temufy.
  `scripts/release/android-check.sh` checks the pin before the EAS build (so a missing or malformed
  pin doesn't use up a build), then the package, a positive `versionCode`, and that the APK is
  signed with the key in the **`ANDROID_SIGNING_CERT_SHA256`** repo variable (Settings → Secrets and variables →
  Actions → Variables). Release runs fail without it; set it to the SHA-256 fingerprint of the
  Android keystore shown on expo.dev (project → Credentials → Android), which the check also prints.
  Each Android build uses one build from the Expo plan's quota, so pull request checks only build
  it when the PR has the **`eas-build`** label. The `release` profile must be on the Temufy ref
  you build (`main` by default).
- **Hand-uploaded files:** `Temufy-Auto-Refresh.shortcut` on the current latest release is
  copied to the new one and checked against GitHub's size and digest. Any error looking it up
  stops the run, so it's never silently dropped.
- **Tokens:** `CROSS_REPO_TOKEN` should be a fine-grained token limited to `SergioDPal/Temufy`
  with **Contents: Read-only**. Checkouts don't keep it on disk (`persist-credentials: false`).
  Publishing uses the workflow's own token, with write access only in the publish job.
- Tests: `node --test "scripts/release/*.test.mjs"` (the publish script, the build checks and the
  SideStore source).

## 💡 Good to know

| | |
|---|---|
| **Not signed by Apple** | Intentional — Sideloadly/AltStore sign it with your free Apple ID at install time |
| **7-day expiry** | Free Apple signatures stop working after 7 days unless refreshed via Sideloadly/AltServer |
| **macOS runner cost** | Counts 10× against your GitHub Actions free-tier minutes |
| **Artifact TTL** | Downloads expire after 14 days (GitHub Actions limit) |
| **Access errors** | If `Checkout target project` fails with a permissions error, the token doesn't have access to that repo |

---

## 🤝 Contributing

Open source and open to contributions — bug reports, feature ideas, or pull requests. Open an issue or PR any time.

## 📄 License

MIT — use, modify, and share freely. See [LICENSE](LICENSE).

---

<div align="center">

Built by [**@adro0303**](https://github.com/adro0303) — software/AI developer who got tired of paying Apple to test his own apps.
More projects → [github.com/adro0303](https://github.com/adro0303)

</div>
