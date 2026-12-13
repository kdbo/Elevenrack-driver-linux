# CI and release management

## Editor preview

This repository's [Tauri editor workflow](../.github/workflows/tauri-editor.yml)
runs manually and on pull requests that touch the editor or its workflow. It
uses Ubuntu 24.04, Node.js 22 and Rust 1.93.1. It runs the frontend and Rust
tests, checks Rust formatting, builds a debug Debian package and checks WebKit
startup and layout under Xvfb without MIDI hardware.

The workflow uploads the debug package as `tauri-editor-preview-deb` for 14 days.
See the [Tauri editor guide](../editor-tauri/README.md) for local builds.

## Distribution releases

The distribution package workflows live in the private
[ElevenRack-builds repository](https://github.com/kdbo/ElevenRack-builds).
`VERSION` records the release version, using Debian notation such as
`0.1.2~rc6` for tag `v0.1.2-rc6`.

The [installation guide](../INSTALLATION.md) covers downloading, verifying and
installing the published driver and Tauri editor packages for each distribution.
See [driver packaging](packaging.md) for local driver builds and kernel
compatibility checks.
