# Eleven Rack on Linux

Experimental Linux audio support for the Digidesign Eleven Rack (`0dba:b011`).
This project patches the existing ALSA USB audio driver so the Eleven Rack can
be used for recording and playback, alongside its USB MIDI connections.
It also provides **Eleven Rack Control** for interface settings and a separate
**Eleven Rack Editor** for editing rigs.

**Website:** [r11linux.eu](https://r11linux.eu), with downloads and
[frequently asked questions](https://r11linux.eu/faq.html).

## Driver: standard ALSA behavior

Linux normally handles USB audio and MIDI devices through the ALSA
`snd-usb-audio` kernel module. It reads the device's USB descriptors to identify
audio streams, channels, sample rates, and controls. Device-specific exceptions
are handled through ALSA's existing *quirk* mechanism.

On the Eleven Rack setup investigated for this project, the unpatched driver
exposes two MIDI inputs and two MIDI outputs, but no PCM audio device for
recording or playback. The Rack's audio interfaces are marked as
vendor-specific, even though they contain USB Audio Class 2 (UAC2) descriptors.
The generic ALSA paths do not fully handle this combination and the Rack's
nonstandard control behavior.

## Driver: what this patch changes

This is a compatibility patch to `snd-usb-audio`, using ALSA's existing audio,
MIDI, and mixer implementation. It does not introduce a separate audio stack.
The changes are restricted to the Eleven Rack's USB device ID.

| Area | Behavior added by this project |
| --- | --- |
| Interface recognition | Explicitly handles the vendor-specific interfaces as standard MIDI, audio, and mixer interfaces, making PCM recording and playback available. |
| Stream synchronization | Pairs playback with capture endpoint `0x83` on interface 4 for implicit feedback, allowing the capture stream to provide playback timing information. |
| Sample rates | Supplies a fallback list of 44.1, 48, 88.2, and 96 kHz because the Rack does not support the standard `GET_RANGE` request. These advertised rates are not all hardware-tested. |
| Pitch control | Skips the unsupported endpoint pitch-control request and uses the existing clock-frequency path. |
| Clock selection | Exposes an ALSA clock selector with Internal, AES, and S/PDIF choices, while excluding proprietary routing units from mixer probing. |
| Error reporting | Reports failed clock-selector writes instead of treating them as successful. |

The resulting audio interface provides **8 input channels and 6 output
channels**. The included WirePlumber configuration gives them useful names
and replaces the misleading surround profile for this device:

| Inputs | Outputs |
| --- | --- |
| Guitar In, Mic In | Main Out L/R |
| Eleven Rig L/R | Re-Amp L/R |
| Digital In L/R | Digital Out L/R |
| Line In L/R | |

**Re-Amp** is also a selectable **Rig Input** source. It feeds the rig from
the USB playback pair **Re-Amp L/R** (channels 3/4). See
[DAW routing](docs/daw-audio.md#re-amp-a-dry-track) to record the processed signal.

ALSA provides the driver; PipeWire and WirePlumber handle desktop audio and
routing above it. Applications opening ALSA directly may still show channel
numbers rather than these names. See [the investigation](docs/investigation.md)
and [the patches](patches/) for implementation details and hardware findings.

## Installation and use

Start with the [installation guide](INSTALLATION.md) for downloading
release packages, installing the driver and editor, first-use checks, and
troubleshooting. Short answers to common questions are in the
[FAQ](https://r11linux.eu/faq.html).

Optional audio setup is covered in the [Ubuntu Studio configuration guide](docs/ubuntu-studio-setup.md).

The Ubuntu `.deb` package includes the driver patches, DKMS build instructions,
Eleven Rack Control, and WirePlumber routing configuration. The editor is
packaged separately.

DKMS builds a patched `snd-usb-audio` module from matching Ubuntu kernel sources
and headers. The installed module overrides the distribution's module, so it
also handles other USB audio devices connected to the system. DKMS rebuilds it
for kernel updates when the required headers and sources are available.
Starting with beta5, the build helper can retrieve matching Ubuntu sources,
including HWE sources, without changing the system's APT repository files.

Build a local package:

```sh
python3 tools/build-deb.py
```

Install it through APT so package dependencies are resolved:

```sh
sudo apt install ./build/packages/eleven-rack-driver_0.1.2~rc6_all.deb
```

Matching headers for the target kernel must be available. Close audio
applications before installation, then reboot to use the installed driver.
For source retrieval, Secure Boot, updates, removal, and troubleshooting,
see [the packaging guide](docs/packaging.md).

### Eleven Rack Control

Open **Eleven Rack Control** from the application menu, or run:

```sh
eleven-rack-control gui
```

The panel provides clock source and status, internal sample-rate selection,
Rig Input, DAW-only monitoring, input/output channel information, and PipeWire buffer-size settings.
The buffer setting applies to the shared PipeWire session. Stop audio
applications before changing the hardware clock or sample rate; applications
choose their streaming rate when opening the device.

The monitoring selector applies Hardware or DAW Only through ALSA. Its state
is read from the Rack and refreshed every five seconds. See [interface settings](docs/interface-settings.md) for control
behavior and limitations, and [REAPER setup](docs/reaper.md) for DAW routing.

**Monitor** opens a second window with the driver's counters (playback gaps,
xruns, stream starts, capture errors), PipeWire timing of the Rack and a check
of where the system handles the Rack's USB interrupts. **Record** writes these
to a log file for a bug report. See
[delayed USB handling](docs/usb-completion-delays.md) for what the counters mean.

### DAWs and system audio

On a PipeWire desktop, opening the Rack directly through ALSA in a DAW can
conflict with PipeWire's hardware access. For applications that support JACK,
use PipeWire's JACK compatibility so the DAW and system audio share the
interface while retaining multichannel routing. This approach was used for
our REAPER setup and can also apply to other JACK-capable audio applications.

See [DAWs, the Eleven Rack, and system audio](docs/daw-audio.md) for setup,
channel routing, buffer settings, and troubleshooting.

## Validation and distribution compatibility

The current releases are 0.1.2 release candidates. On Ubuntu 26.04 the
driver has been used for long recording and playback sessions on a
development laptop with an Eleven Rack, and it also runs on a second
machine (Ubuntu Studio 26.04). 0.1.2 rc1 has been confirmed to install
and work on Arch Linux, Fedora 43, Fedora 44 and Ubuntu. Long audio tests
have been done on one laptop with one Rack only; not every rate, control,
kernel and hardware combination has been tested.

## Distribution test matrix

Status as of 2026-11-10, for x86_64/amd64, from the 0.1.2 rc3 package build
(the driver is the same in rc4). **Passed** means the check succeeded on the
kernel shown; **User-confirmed** means that release was installed and
used on that distribution; **Not tested** means no result is recorded.

| Distribution | Packages | Driver build in CI (DKMS) | Package installation in CI | Installed and used by the user |
| --- | --- | --- | --- | --- |
| Ubuntu 24.04 LTS | `.deb` | Passed: `6.8.0-149-generic` | Passed | Not tested |
| Ubuntu 24.04 LTS, HWE | `.deb` | Passed: `7.0.0-42-generic` | Passed | User-confirmed (beta5, VM) |
| Ubuntu 24.10 | `.deb` | Passed: `6.11.0-29-generic` | Passed | Not tested |
| Ubuntu 25.04 | `.deb` | Passed: `6.14.0-37-generic` | Passed | Not tested |
| Ubuntu 25.10 | `.deb` | Passed: `6.17.0-41-generic` | Passed | Not tested |
| Ubuntu 26.04 LTS | `.deb` | Passed: `7.0.0-43-generic` | Passed | User-confirmed (rc1); long audio tests on hardware |
| Ubuntu 26.10 | `.deb` | Passed: `7.3.0-10-generic` | Passed | Not tested |
| Fedora 43 | `.rpm` | Passed: `7.3.3-100.fc43` | Passed | User-confirmed (rc1) |
| Fedora 44 | `.rpm` | Passed: `6.19.10-300.fc44`, `7.3.3-200.fc44` | Passed | User-confirmed (rc1) |
| CentOS Stream 10 | `.rpm` (DKMS from EPEL) | Passed: `6.12.0-281.el10` | Passed | Not tested |
| Arch Linux | `.pkg.tar.zst` | Module built against `7.2.14.arch1-1` | Not tested in CI (package metadata and checksums only) | User-confirmed (rc1) |
| Debian | none | Not tested | Not tested | Not tested |
| openSUSE | none | Not tested | Not tested | Not tested |

The CI checks run in containers with each distribution's own kernel headers
and sources: they build the driver with DKMS for the kernels shown and
install the driver and editor packages together. On Fedora and CentOS they
also check the editor's libraries and remove both packages again; the
Ubuntu build starts the editor once without MIDI hardware. They do not test
audio, latency or a reboot on real hardware.
Other architectures, Secure Boot and later kernel updates are not covered.
On Fedora and CentOS, building for a kernel the package was not built with
needs internet access.

Build workflows are maintained in the private
[ElevenRack-builds repository](https://github.com/kdbo/ElevenRack-builds).
Earlier build results (up to beta5) are in
[the build matrix](docs/compatibility-builds.json) and
[the HWE regression result](docs/hwe-build.json). The former public
workflows are stored in the external archive, with their paths and checksums
recorded in [the archive manifest](docs/archived-workflows.json).

## Building and temporarily testing the driver

For development without installing the `.deb`, build the module with:

```sh
bash tools/build-module.sh
```

After closing USB audio and MIDI clients, temporarily load it with:

```sh
sudo bash tools/load-experimental.sh
```

This leaves the installed module on disk and makes no persistent configuration
changes. To restore the installed driver, reboot or run:

```sh
sudo modprobe -r snd_usb_audio
sudo modprobe snd_usb_audio
```

Matching kernel sources and headers are required. See
[the investigation](docs/investigation.md) for the recorded build and audio tests.

## Eleven Rack Editor

The separate Linux editor uses [Tauri and Rust](editor-tauri/README.md), with
native ALSA MIDI and the shared interface from `editor/src`. It provides rig
editing, preset browsing and transfer controls, and a tuner. Tuner note
recognition and reference-frequency changes have been confirmed on hardware;
editing and preset writes still need broader validation.

See [the editor guide](editor-tauri/README.md) for startup, packaging, and use, and
[the editor investigation](docs/editor.md) for its upstream ancestry and
protocol research.

## Releases

For automatic package builds and publishing tagged GitHub Releases, see
[CI and release management](docs/releases.md).

## Licensing and credits

Original tools and the control panel use the [MIT License](LICENSE).
Original kernel patches and the kernel patch helper use GPL-2.0-or-later.
Existing kernel code and third-party components retain their upstream licenses.
See [the licensing overview](LICENSING.md) for the exact scope and license texts.

[Credits and references](CREDITS.md) record the projects, developers, and
examples used during development, including the editor's upstream authors
and Paul Bender's contributions to the monitoring investigation.
