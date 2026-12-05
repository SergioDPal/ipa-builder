# Hamstr Music

Hamstr is a self-hosted music library. Set up your own server with the desktop wizard, then listen from your phone.

[Download the latest release](https://github.com/SergioDPal/ipa-builder/releases/latest) · [Español](README.es.md) · [Builder and maintainer documentation](BUILDER.md)

## 1. Set up your music server

From the latest release, download **Hamstr Music** for the computer you’ll use for setup:

| Computer | Download |
| --- | --- |
| Windows | Hamstr-Music-Windows.exe |
| Mac with Apple Silicon (M-series) | Hamstr-Music-macOS-arm64.dmg |
| Mac with an Intel processor | Hamstr-Music-macOS-x64.dmg |
| Linux | Hamstr-Music-Linux.AppImage |

Open the setup wizard and follow its Cloudflare steps. You’ll use your own Cloudflare account and choose a library password. When the server is ready, use **Manage my library** to upload audio you have permission to store.

## 2. Install Hamstr on your phone

Use **Install Hamstr on your phone** in the wizard for the step-by-step guide and download QRs.

- **Android:** Scan the download QR or download **Hamstr.apk** from the release. This is a direct APK install, not a Google Play download, so Android may ask you to allow installation from the app that opened it.
- **iPhone:** Follow the wizard to set up SideStore and LocalDevVPN. In SideStore, add the source from the wizard’s QR, then tap **Install** for Hamstr. If adding the source doesn’t work, download **Hamstr.ipa** and open it in SideStore. The refresh instructions are in the wizard.

## 3. Connect to your library

Scan the **server connection QR** in the desktop wizard and enter the library password you chose. This is a different QR from the app download. Your music stays on your own server.

## About this repository

This public repository contains the release tooling and published downloads. The Hamstr application source is in a separate private repository. For workflows, signing, release inputs and fallback configuration, see [Builder and maintainer documentation](BUILDER.md).

The build tooling is based on [**adro0303/ipa-builder**](https://github.com/adro0303/ipa-builder). Thanks to [Adrián (@adro0303)](https://github.com/adro0303) for the original project. See the [MIT license](LICENSE) for the tooling.
