# Attribution for bundled software and fonts

Koko distributes the assets and libraries described here under their applicable terms. The license and copyright quotations below preserve the upstream wording. The [MIT license](LICENSE) covers Koko’s own source.

## Code and design work from other projects

**[Blood 0.0.23](https://github.com/anomalyco/blood/tree/v0.0.23).** The desktop app and the daemon include the Blood runtime compiled into WebAssembly.

```text
MIT License

Copyright (c) 2026 Anomaly

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

**[Etch](https://github.com/francogalfre/etch/tree/f18d0d142cb5719209d2cd169184c1463d70466c).** The daemon's project memory experiment uses its memory, capture and search rules, with changes, compiled into WebAssembly. The source is in `crates/koko-daemon/blood/project-memory`.

```text
MIT License

Copyright (c) 2026 Franco Galfré

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

**Additional MIT-licensed source.** The following notice applies to portions of the source tree:

```text
MIT License

Copyright (c) 2026 Treshnanda

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

**Synara.** Koko adopted window translucency techniques from [Synara](https://github.com/Emanuele-web04/synara) at `299fd573b1d6520c323a87c78d30be74e87e53e1`. The adapted behavior lives in the desktop translucency, native window blur, window material, and slider modules. The app uses its own theme presets.

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.
Copyright (c) 2026 Emanuele Di Pietro

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

**Zeron.** Window glass tints, highlight and rim values, a segmented thumb plate, and readability floors draw on [Zeron](https://github.com/zeronsh/zeron) at `911ec56e`. The related app code is in glass, GlassEdge, Segmented, and translucency. Koko’s `edgeFade` implementation was written for its pinned GPUIX and Zed forks from the technique, without copying from the ZUI fork. Attribution here covers the values and techniques.

```text
MIT License

Copyright (c) 2026 Wing

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

**Pals upstream (Apache-2.0).** Koko Pals (#248) adapt an upstream companion design: the Pal profile, version and session-link model, the Pal folder, the session prompt and its guidance text, the memory engine and its search, presets of behavior, and the desktop and mobile flows. Adapted files carry a header with the upstream copyright, and each was modified for Koko. The upstream work is licensed under the Apache License 2.0; its full text and `NOTICE`, retained verbatim, are in [third_party/pals-upstream](third_party/pals-upstream/).

```text
Cindy
Copyright 2026 XD Inc.

This product includes software developed by XD Inc.

Licensed under the Apache License, Version 2.0 (the "License"); you may not
use these files except in compliance with the License. You may obtain a copy
of the License at http://www.apache.org/licenses/LICENSE-2.0
```

**[jpeg-encoder 0.7.1](https://github.com/vstroebel/jpeg-encoder).** The daemon encodes pictures for remote control with this crate, under its MIT license. Portions of it are ported from the Independent JPEG Group's software, so: this software is based in part on the work of the Independent JPEG Group.

## Icon artwork in the mobile app

The mobile Anime, Kawaii, and Line icon sets bundle SVG artwork from `@withicons/static` 0.6.0, the Clay set bundles SVG artwork from `@withicons/static-plus` 0.6.0, and the Kubai set bundles SVG artwork from `kubai-icons-static` 0.28.1 (the colour set, with shadow and highlight filters stripped for the mobile SVG renderer). The artwork lives in `apps/mobile/src/ui/iconArtwork/`; only the glyphs Koko's meaning registry names are bundled.

The remaining styles from those catalogues, the other Kubai variants, and the Hugeicons Stroke Rounded style from `@hugeicons/core-free-icons` 4.5.0 are downloadable icon packs: the app fetches only the registry glyphs from the pinned upstream packages, verifies them against the manifest in `apps/mobile/src/ui/iconPackManifest.ts`, and stores them on the device. All of these packages are MIT licensed:

```text
MIT License

Copyright (c) 2026 with icons contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

```text
MIT License

Copyright (c) 2026 Kubai087 and the Kubai Icons contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

```text
MIT License

Copyright (c) 2025 Hugeicons

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Windows redistributable components

The setup executable bundles Microsoft’s app-local VC runtime DLLs, including `vcruntime140.dll`, `vcruntime140_1.dll`, and the expected `msvcp140` variants. The build retrieves them from Visual Studio’s versioned x64 VC14x CRT redist folder. Their distribution follows the Visual Studio license and REDIST.TXT list.

Koko’s Windows WebView library statically links the Microsoft WebView2 loader from SDK 1.0.3650.58 through `webview2-com-sys`. The `webview2-com` and `windows` crates carry MIT or Apache-2.0 terms. For the Microsoft SDK, consult LICENSE.txt in the NuGet package. Setup contains Microsoft’s Evergreen bootstrapper, which installs the runtime only if absent. Microsoft maintains the runtime and provides the [WebView2 distribution terms](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution). Koko’s project license does not cover the Microsoft binaries.

## Embedded PDF.js viewer assets

The daemon embeds the PDF.js module and worker from `pdfjs-dist@4.10.38` under `crates/koko-daemon/src/pdf_assets/`, gzip compressed, with the Apache License 2.0 text beside them in `LICENSE`. The hashes below cover the checked-in `.gz` files. A daemon test refuses drift from this record, so replacing an asset means reviewing the new version and updating the version and hashes together.

| File | SHA-256 |
| :--- | :--- |
| `pdf.min.mjs.gz` | `305391c36155f32ebf852d1a04ccdf9807bbd6d0eb049940c5612fd840ab349e` |
| `pdf.worker.min.mjs.gz` | `afbe1604882671c499934bcc89c88c37127779f960828acd62cb69687b2a79b4` |

## Fonts that ship in the apps

| Family | Origin and use |
| :--- | :--- |
| JetBrains Mono | [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono). Regular, Light, Medium, and italic files are version 2.211. SemiBold and Bold come from 2.304. The unmodified assets serve code on Windows/Linux and terminals and artifacts across platforms. |
| Cal Sans | The regular 1.000 file is the unmodified [Cal Sans](https://github.com/calcom/font) asset used in desktop branding. |
| Geist and Geist Mono | [v1.9.2](https://github.com/vercel/geist-font/releases/tag/v1.9.2) supplies unmodified variable desktop fonts and static mobile files. |
| Inter | [Inter v4.1](https://github.com/rsms/inter) supplies the unmodified regular and italic variable files for Windows and Linux. Windows 11 can use Segoe UI Variable in their place. |

JetBrains Mono v2.304 checksums:

| File | SHA-256 |
| :--- | :--- |
| SemiBold | `1b3bfa1ed5665a4ce3f9feb68d2d4e40e70bf8b4b7d9a3edd418f321b4e166a0` |
| Bold | `5590990c82e097397517f275f430af4546e1c45cff408bde4255dad142479dcb` |

```text
Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)
Copyright 2021 The Cal Sans Project Authors (https://github.com/calcom/font)
Copyright 2026 The Geist Project Authors (https://github.com/vercel/geist-font)
```

These families use the SIL Open Font License 1.1 reproduced here.

```text
Copyright (c) 2016 The Inter Project Authors (https://github.com/rsms/inter)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL

-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION AND CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

## Linux WebView and its companion libraries

The AppImage, deb, and rpm ship a private WPE WebKit 2.54.2 build under `resources/wpe/`. The upstream [source archive](https://wpewebkit.org/releases/wpewebkit-2.54.2.tar.xz) has SHA-256 `f3284e19e47fcb5ac8c63c2e1c113dbd65b2423eb8a545f5b345707829004f56`. Build instructions and patches are in [native/wpe](apps/gpuix/native/wpe/). The archive and those patches are the source for the shipped WebKit build. WebCore and parts of JavaScriptCore carry LGPL 2.1-or-later terms. Other parts use BSD-style licenses. Koko dynamically links `libWPEWebKit-2.0.so.1` through `libkoko-webview.so`, keeping the library replaceable.

The distribution also carries supporting Ubuntu 22.04 versions of ICU, libsoup 3, libxml2, libxslt, libwebp, libjpeg-turbo, Little CMS, libepoxy, libseccomp, libpsl, nghttp2, HarfBuzz ICU, libidn2, libunistring, PCRE, libbsd, libmd, and libatomic, plus the separate bubblewrap sandbox executable. The `libatomic` GCC Runtime Library Exception accompanies its GPL-3 terms. The shipped `resources/wpe/SOURCES.txt` identifies exact source package versions, and the matching notices are in `resources/wpe/licenses/`. See the [Ubuntu Jammy source packages](https://launchpad.net/ubuntu/jammy).

| GNU-licensed supporting component | Terms |
| :--- | :--- |
| libsoup 3 | LGPL 2 or later |
| libseccomp | LGPL 2.1 |
| libidn2 | LGPL 3 or later, or GPL 2 or later. Koko ships the library without the associated tools. |
| libunistring | LGPL 3 or later, or GPL 2 or later |
| bubblewrap | LGPL 2 or later, as a separate sandbox executable |

For WPE WebKit and the GNU-licensed components in this table, Koko offers the complete corresponding source for the exact shipped versions on physical media upon request, for no more than distribution cost, for three years after release. The packages keep the dynamically linked libraries as separate, replaceable files.

## Icon artwork

The desktop and mobile icon sets bundle only the glyphs named in their meaning registries, rendered from these MIT-licensed packages; the packages themselves are not runtime dependencies. Downloadable icon packs fetch the same registry glyphs from the pinned package versions below on demand and verify them against a bundled SHA-256 manifest before installing.

- Anime, Kawaii, and Line artwork, and the downloadable with-icons styles: `@withicons/static` 0.6.0. Copyright (c) 2026 with icons contributors.
- Clay artwork and the downloadable with-icons plus styles: `@withicons/static-plus` 0.6.0. Copyright (c) 2026 with icons contributors.
- Kubai artwork and its downloadable variants: `kubai-icons-static` 0.28.1. Copyright (c) 2026 Kubai087 and the Kubai Icons contributors.
- Downloadable Hugeicons artwork: `@hugeicons/core-free-icons` 4.5.0, Stroke Rounded style. Copyright (c) Hugeicons.
- Current artwork: duotone silhouettes vendored from the previously bundled MIT-licensed glyph package, version 4.3.3.
- Muse Code's mark in `apps/gpuix/src/assets/providers/` and `apps/mobile/src/generated/provider-marks.json`: from T3 Code, MIT License, Copyright (c) 2026 T3 Tools Inc. (text above). The Meta logo remains a trademark of Meta Platforms, Inc.; it identifies the agent only.
- File identity marks: language, framework, and tool brand paths in `packages/koko-client/src/fileIcons.ts` come from Simple Icons 16.41.0, dedicated to the public domain under CC0 1.0 Universal. The package is not a runtime dependency. Brand names and logos remain trademarks of their owners; the marks identify file types only.

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
