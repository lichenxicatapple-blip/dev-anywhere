# Third-Party Notices

`@dev-anywhere/proxy` bundles `@xterm/addon-unicode-graphemes` 0.4.0 with a
correction to Unicode data reads from Node buffers.

- Project: [xterm.js](https://github.com/xtermjs/xterm.js)
- Copyright (c) 2023, The xterm.js authors
- License: MIT; see [`licenses/xterm-unicode-graphemes-MIT.txt`](./licenses/xterm-unicode-graphemes-MIT.txt)
- Upstream fix: [xterm.js #6080](https://github.com/xtermjs/xterm.js/pull/6080)

`@dev-anywhere/proxy` includes an unmodified copy of `scrcpy-server` 4.1.

- Project: [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)
- Release: [v4.1](https://github.com/Genymobile/scrcpy/releases/tag/v4.1)
- Bundled file SHA-256: `deacb991ed2509715160ffdc7907e47b4160eb30d1566217e9047fd5b8850cae`
- Copyright (C) 2018 Genymobile
- Copyright (C) 2018-2026 Romain Vimont
- License: Apache License 2.0; see [`licenses/Apache-2.0.txt`](./licenses/Apache-2.0.txt)

The server binary also contains the following components or derived code:

- Kotlin standard library 2.2.10, Copyright JetBrains and Kotlin contributors,
  under the Apache License 2.0.
- JetBrains annotations 13.0, Copyright JetBrains, under the Apache License 2.0.
- Android Open Source Project interfaces, under the Apache License 2.0.
- Kotlin collection code derived from GWT, Copyright (C) 2007-2008 Google Inc.,
  under the Apache License 2.0.
- Kotlin unsigned-number code derived from Guava, Copyright (C) 2011 The Guava
  Authors, under the Apache License 2.0.
- Kotlin time code derived from ThreeTenBP, Copyright (c) 2007-present Stephen
  Colebourne and Michael Nascimento Santos, under the BSD 3-Clause License; see
  [`licenses/BSD-3-Clause.txt`](./licenses/BSD-3-Clause.txt).
- Kotlin math code derived from Boost special math functions, Copyright Eric
  Ford and Hubert Holin 2001, under the Boost Software License 1.0; see
  [`licenses/Boost-1.0.txt`](./licenses/Boost-1.0.txt).

Direct file transfers use the optional [node-datachannel](https://github.com/murat-dogan/node-datachannel)
dependency and its platform-specific binaries, distributed under the Mozilla
Public License 2.0. The source and license are available from that project.

iOS Simulator previews use Meta's [idb companion](https://github.com/meta/idb/releases/tag/v1.8.0).
The Proxy downloads the upstream macOS arm64 release on first use. The idb source
is distributed under the [MIT License](https://github.com/meta/idb/blob/v1.8.0/LICENSE).

The third-party licenses apply only to their respective components. They do not
change the MITNC-1.0 license for DEV Anywhere's own source code.
