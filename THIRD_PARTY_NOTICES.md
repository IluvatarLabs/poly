# Third-party notices

## Codeshi (formerly Throughline)

Parts of this package are derived from Codeshi (formerly Throughline), https://github.com/AhmedNavaz/throughline,
commit b5f6104. The CSS, the HTML and the icons in `public/` are copied from it. Parts of `src/`, `server/` and `public/*.js`
closely follow its code. Its licence:

```
MIT License

Copyright (c) 2026 Ahmed Nawaz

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

## jsdiff 8.0.4

`src/final-conversation/diff.cjs` is the jsdiff 8.0.4 distribution,
used to read Claude's structured edit results and format retained turn
patches, following T3 Code's `claudeFileChangeText`. BSD-3-Clause;
Copyright (c) 2009-2015 Kevin Decker. Full license:
`src/final-conversation/LICENSE-diff.txt`. Source: https://github.com/kpdecker/jsdiff.
Loaded in the engine on the first structured file edit; no page fetch.

## The colour themes (`public/final-settings/themes/`)

Settings › Appearance & Keys offers 88 themes in total: Poly Light and Poly Dark, Poly's own (`public/styles.css`,
`public/themes.css`, from Codeshi's CSS, above), and the 86 palettes below, a sheet each, `public/final-settings/themes/<id>.css`,
whose first line names its upstream project; the cards' colours are in `public/final-settings/theme-cards.css`.
Each is listed below with its upstream project, licence, and copyright line. They fall into these groups:

- **23 adapted from Herdr's, Zed's, and OpenCode's open-source theme definitions.** Terminal colours are taken from
  Orca's terminal themes where Orca includes the palette, otherwise from the palette's own file or derived from the
  palette's own colours (noted as "by role (ours)"). Sidebars use the upstream theme's panel colour or a shade of the
  background.
- **58 open-source editor palettes** whose upstream origins and licences are recorded in Shiki's TextMate theme
  registry (`shikijs/textmate-grammars-themes`, `packages/tm-themes/index.js`, at `8f1828e`), and for the ten Pierre
  themes in `@pierre/theme` (`pierrecomputer/pierre`, `packages/theme/themes/`, at `e46ea73`). Each sheet uses colours
  from its upstream theme's palette, with any contrast adjustments noted under "Where a sheet's colours are not its
  origin's" below.
- **Poly Black and Poly White**, Poly's own neutral palettes with no third-party palette behind them, paired with Poly
  Dark's and Poly Light's accents; their terminal colours are VS Code's defaults (the row "Dark Plus, Light Plus"
  below), Poly White's as under "Where a sheet's colours are not its origin's".
- **Codex Dark and Codex Light**, neutral dark and light palettes matching Codex's default dark and light colour scheme.
- **MiniMax Dark**, Poly's own dark palette on the Colour System of MiniMax's brand book: colour values only, no theme file
  of anyone's, and none of MiniMax's marks (its logo and its gradient).

| Sheets | Origin | Licence and copyright line | Colours read in |
|---|---|---|---|
| Ayu Light, Ayu Mirage, Ayu Dark | Ayu (`ayu-theme`); its palette, `ayu-theme/ayu-colors` | MIT; "Copyright (c) 2016 Ike Kurghinyan" (`ayu-theme/vscode-ayu`; Zed's copy, which these colours came through, reads "Ike Ku"); `ayu-colors`: MIT, "Copyright (c) Konstantin Pschera <me@kons.ch> (kons.ch)" | Zed, `assets/themes/ayu/ayu.json` at `90549ab`; terminal: Zed's file (Light, Mirage), Orca (Dark) |
| Catppuccin Latte, Catppuccin Mocha | Catppuccin (`catppuccin/catppuccin`) | MIT; "Copyright (c) 2021 Catppuccin" | Herdr, `src/app/state.rs` at `e8d7d97`; terminal: Orca |
| Dracula | Dracula (`dracula/dracula-theme`) | MIT; "Copyright (c) 2023 Dracula Theme" | Herdr; Orca |
| Everforest Light, Everforest Dark | Everforest (`sainnhe/everforest`) | MIT; "Copyright (c) 2019 sainnhe" | OpenCode, `packages/ui/src/theme/themes/everforest.json` at `0663368`; Orca |
| Flexoki Light, Flexoki Dark | Flexoki (`kepano/flexoki`) | MIT; "Copyright (c) 2023 Steph Ango" | OpenCode, `flexoki.json`; terminal: the palette's own colours (ours) |
| Gruvbox Light, Gruvbox Dark | Gruvbox (`morhetz/gruvbox`) | MIT, by its README ("MIT/X11") and its `package.json` ("MIT"); it has no licence file and no copyright line, and its `package.json` names its author, Pavel Pertsev | Herdr; Orca |
| Kanagawa Lotus, Kanagawa | Kanagawa (`rebelot/kanagawa.nvim`) | MIT; "Copyright (c) 2021 Tommaso Laurenzi" | Herdr; terminal: the palette's own colours (Lotus, ours), Orca (Kanagawa) |
| Nord | Nord (`nordtheme/nord`) | MIT; "Copyright (c) 2016-present Sven Greb <development@svengreb.de> (https://www.svengreb.de)" | Herdr; Orca |
| One Light, One Dark | Atom's One (`atom/one-light-syntax`, `atom/one-dark-syntax`) | MIT; "Copyright (c) 2016 GitHub Inc." (each one's `LICENSE.md`; Zed's copy reads 2014) | Herdr; Orca |
| Rosé Pine Dawn, Rosé Pine | Rosé Pine (`rose-pine/rose-pine-theme`) | MIT; "Copyright (c) 2023 Rosé Pine" | Herdr; Orca |
| Solarized Light, Solarized Dark | Solarized (`altercation/solarized`) | MIT; "Copyright (c) 2011 Ethan Schoonover" | Herdr; Orca |
| Tokyo Night Day, Tokyo Night | Tokyo Night as `folke/tokyonight.nvim` makes its Day and Night; the theme's first, `tokyo-night/tokyo-night-vscode-theme`: MIT, "Copyright (c) 2018-present Enkia" | Apache-2.0, its `LICENSE` with no copyright line but the template's, and no `NOTICE` | Herdr; terminal: the palette's own colours (Day, ours), Orca (Night) |
| Andromeeda | Andromeda (`EliverLara/Andromeda`) | MIT; "Copyright (c) 2017 <eliverlara@gmail.com>" | Shiki theme registry / upstream theme |
| Catppuccin Frappé, Catppuccin Macchiato | Catppuccin for VS Code (`catppuccin/vscode`) | MIT; "Copyright (c) 2021 Catppuccin" | The same |
| Dark Plus, Light Plus | VS Code's own (`microsoft/vscode`, `extensions/theme-defaults`) | MIT; "Copyright (c) 2015 - present Microsoft Corporation" | The same |
| Monokai, Red | VS Code's (`microsoft/vscode`, `extensions/theme-monokai`, `extensions/theme-red`), from Colorsublime-Themes by their `cgmanifest.json` | MIT; "Copyright (c) 2015 - present Microsoft Corporation"; Colorsublime-Themes: MIT, "Copyright (c) 2015 Colorsublime.com" (VS Code's `ThirdPartyNotices.txt`) | The same |
| Dracula Theme Soft | Dracula for VS Code (`dracula/visual-studio-code`) | MIT; "Copyright (c) 2016 Dracula Theme" | The same |
| GitHub Dark, GitHub Dark Default, GitHub Dark Dimmed, GitHub Dark High Contrast, GitHub Light, GitHub Light Default, GitHub Light High Contrast | GitHub's theme for VS Code (`primer/github-vscode-theme`) | MIT; "Copyright (c) 2020 Primer" | The same |
| Gruvbox Dark Hard, Medium and Soft, Gruvbox Light Hard, Medium and Soft | Gruvbox for VS Code (`jdinhify/vscode-theme-gruvbox`), after `morhetz/gruvbox` (above) | MIT; "Copyright © 2017 JD" | The same |
| Horizon, Horizon Bright | Horizon (`alexandernanberg/horizon-theme-vscode`) | MIT; "Copyright (c) 2018 Jonathan Olaleye" | The same |
| Houston | Houston (`withastro/houston-vscode`) | MIT; "Copyright (c) 2022 The Astro Technology Company" | The same |
| Kanagawa Dragon, Kanagawa Wave | Kanagawa for VS Code (`metapho-re/kanagawa-vscode-theme`), after `rebelot/kanagawa.nvim` (above) | MIT; "Copyright (c) 2025 Pierre-Alain Castella" | The same |
| LaserWave | LaserWave (`Jaredk3nt/laserwave`) | MIT; "Copyright (c) 2019 Jared Jones" | The same |
| Material Theme, Darker, Lighter, Ocean and Palenight | Material Theme (`antfu/vsc-material-theme`) | Apache-2.0; "Copyright 2017 Mattia Astorino", its `LICENSE`'s appendix; no `NOTICE` | The same |
| Min Dark, Min Light | Min (`miguelsolorio/min-theme`, the registry's `misolori/min-theme`) | MIT; "Copyright (c) 2018-2021 Miguel Solorio" | The same |
| Night Owl, Night Owl Light | Night Owl (`sdras/night-owl-vscode-theme`) | MIT; "Copyright (c) 2018 Sarah Drasner" | The same |
| One Dark Pro | One Dark Pro (`Binaryify/OneDark-Pro`) | MIT; "Copyright (c) 2013-2022 Binaryify" | The same |
| Pierre Dark, Dark Soft, Dark Vibrant, Dark Protanopia & Deuteranopia, Dark Tritanopia, Pierre Light, Light Soft, Light Vibrant, Light Protanopia & Deuteranopia, Light Tritanopia | `@pierre/theme` (`pierrecomputer/pierre`, `packages/theme`) | Apache-2.0; "Copyright 2025 Pierre Computer Company", its `LICENSE`'s appendix; its `NOTICE.md`, below | `pierrecomputer/pierre` |
| Plastic | Plastic (`will-stone/plastic`) | MIT; "Copyright (c) 2017-present, Will Stone" | Shiki theme registry / upstream theme |
| Poimandres | Poimandres (`drcmda/poimandres-theme`) | MIT; "Copyright (c) 2023 drcmda" | The same |
| Rosé Pine Moon | Rosé Pine for VS Code (`rose-pine/vscode`) | MIT; "Copyright (c) 2021 Rosé Pine" | The same |
| Slack Dark, Slack Ochin | Slack Theme (`slack-theme/visual-studio-code`) | MIT; "Copyright (c) 2017 Felipe Mendes" | The same |
| Snazzy Light | Snazzy Light (`loilo/vscode-snazzy-light`) | MIT; "Copyright (c) 2020 Florian Reuschel" | The same |
| Synthwave '84 | Synthwave '84 (`robb0wen/synthwave-vscode`) | MIT; "Copyright (c) 2019 Robb Owen" | The same |
| Vesper | Vesper (`raunofreiberg/vesper`) | MIT; "Copyright (c) 2023 Rauno Freiberg" | The same |
| Vitesse Black, Vitesse Dark, Vitesse Light | Vitesse (`antfu/vscode-theme-vitesse`) | MIT; "Copyright (c) 2020 Primer", "Copyright (c) 2021 Anthony Fu" | The same |
| Poly Black, Poly White | Poly's own (above) | No third party's palette | Poly Dark's and Poly Light's tokens, `public/styles.css` |
| Codex Dark, Codex Light | Matching the Codex desktop app's default dark and light palettes | Color values only | Poly's theme sheets |
| MiniMax Dark | Poly's own palette on the Colour System of MiniMax's brand book (`minimax.io/brand-vi`); no theme file of MiniMax's, none of its marks | Color values only; MiniMax's name is MiniMax's | Poly's theme sheets |

### Where a sheet's colours are not its origin's

Each sheet's window, sidebar, text, accent, and sixteen terminal colours match its upstream origin: for the 58, the
upstream theme files named above; for the 23, the palette's own published file
(Catppuccin's `palette.json` and Rosé Pine's, in `catppuccin/palette` and `rose-pine/palette`, Everforest's
`palette.md` and `autoload/everforest.vim`,
Flexoki's `css/flexoki.css`, Gruvbox's `colors/gruvbox.vim`, Kanagawa's `lua/kanagawa/colors.lua` and `themes.lua`,
Nord's `src/nord.css`, Atom's One `styles/colors.less`, Solarized's `README.md`, tokyonight.nvim's
`extras/lua/tokyonight_night.lua` and `tokyonight_day.lua`, Dracula's VS Code file, Ayu's `themes/*.yaml` with its
VS Code files). Where an origin names no terminal colour, VS Code's default for it counts as the origin's, as VS Code
draws it. Every colour not named here is its origin's own.

- **Secondary text and dividers, in every sheet** (`--muted`, `--faint`, `--border`, `--border-strong`,
  `--input-border`): where the origin's read under the contrast `npm run check:tokens` holds every theme to (secondary
  text 7:1 on its grounds, dividers 1.5:1 and 2:1), moved toward the text, or from the ground away from it, until they
  do. Where that put secondary text past the text, the text (`--text`, and `--text-strong` where it was weaker) was raised
  to it, so that a hint never reads stronger than its title.

- **Horizon, Synthwave '84:** the text, `#d4d4d4`, is Dark Plus's editor text; the origin names no editor
  text colour (its window's text colour is `#D5D8DA` and `#ffffff`). **Horizon Bright:** the text, `#000000`,
  is Light Plus's; its origin's window text colour is `#06060C`.
- **Light Plus and Poly White:** terminal bright red, blue, magenta and cyan, `#cd3131`, `#0451a5`, `#bc05bc` and
  `#0598bc`, VS Code's former light defaults; Light Plus names none, and VS Code's light defaults are now `#f14c4c`,
  `#3b8eea`, `#d670d6` and `#29b8db` (`src/vs/workbench/contrib/terminal/common/terminalColorRegistry.ts`).
- **Ayu Light, Ayu Mirage, Ayu Dark:** read through Zed's file, whose colours stand a step from Ayu's own in many places
  (Ayu Dark's window `#0d1016` to Ayu's `#0d1017`, its accent `#5ac1fe` to `#59c2ff`), and of whose terminal colours
  several are in neither Ayu's files nor its VS Code theme. Ayu's palette is made by its own generator from base colours
  and steps (`ayu-colors`, `src/`), which was not run, so which of these match an earlier Ayu release is unverified.
- **Rosé Pine Dawn:** terminal white and bright white, `#575279`, Orca's, are not in Rosé Pine's palette today (its
  Dawn text is `#464261`, the sheet's text).
- **Everforest Dark:** terminal bright black `#697379`; **Everforest Light:** terminal white `#dfd9a8`; both Orca's,
  neither in Everforest's palette files nor found in `sainnhe/everforest` by GitHub's code search.
- **One Dark:** terminal bright white `#ffffff`, Orca's; Atom's One Dark names no terminal colours.
- **MiniMax Dark:** the brand book's black `#000000`, coral `#FF6452`, deep red `#9A0010` (darkened, the selection) and the
  gradient stops `#FF3763`, `#A36AFF`, `#1BA4FF` and `#38CDFF` are the sheet's as flat colours. Every other colour is Poly's:
  tints of those, the page's `#0a0a0a` and the greys of its text, and, the brand naming none, Poly Dark's greens, teal, warning
  amber, agent marks and state tints, and VS Code's terminal green and bright black.
- **Worked from the palette by the generator** (the sheet says "by role (ours)"): Flexoki Dark's terminal black, bright
  black and bright white; Flexoki Light's terminal white and bright white; Kanagawa Lotus's terminal white and bright
  white; Tokyo Night Day's terminal white and bright white.
- **The sidebars of the 23 read from Herdr, Zed and OpenCode,** but Catppuccin Mocha's and Tokyo Night's: the reader's own panel colour or the
  generator's shade of the background, in no palette.

### The licences

Each origin marked MIT above is under the MIT licence's permission notice, word for word the one quoted with Codeshi's
at the head of this file, with the copyright line
the table gives. Each marked Apache-2.0 is under the Apache License 2.0, given whole below with what each copy differs
by, and the copyright line the table gives.

`@pierre/theme`'s `NOTICE.md`, whole, at `e46ea73`:

````
This theme was built on top of
[GitHub's Visual Studio Code Theme](https://github.com/primer/github-vscode-theme),
reusing its technique and build tooling, which we have since iterated on for
more specific language tokens.

`@pierre/theme` is licensed under Apache-2.0 (see `LICENSE`). The original MIT
license for `primer/github-vscode-theme` is included below for attribution.

Original license for `primer/github-vscode-theme`:

```
MIT License

Copyright (c) 2020 Primer

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
````

### Herdr and the Apache License 2.0

Herdr (`herdrdev/herdr`, its `Cargo.toml`) is licensed under the Apache License 2.0; the colours of 16 of the
themes are read from its `src/app/state.rs`. Its `LICENSE`, whole, below, is word for word Tokyo Night's and
`@pierre/theme`'s but for the appendix's copyright line, and Material Theme's but for that line and the appendix's
brackets, which it writes `"{}"`:


```
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

### The ACP Registry

Poolside's and Cortex Code's logos in `public/marks.js` are the ACP Registry's (`agentclientprotocol/registry`)
`poolside/icon.svg` and `cortex-code/icon.svg` at `6010417`, Cortex Code's without its ®. The registry is licensed under
the Apache License 2.0. Its `LICENSE` is the text above but for section 5's "submitted to the Licensor" (above:
"submitted to Licensor"), with no appendix and no copyright line; it has no `NOTICE`.

### LobeHub Icons

The DeepSeek Harness (`dsh`) logo in `public/marks.js` is the DeepSeek monochrome icon from LobeHub Icons
(`lobehub/lobe-icons`, via Herdr's `defaults/icons/dsh-tui.svg`). Its `LICENSE`:

```
MIT License

Copyright (c) 2023 LobeHub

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

### Orca

The terminal colours of 17 of the themes are read from Orca's `src/shared/terminal-themes/` at `ab304f7`, and most
agents' logos in `public/marks.js` from Orca at `ab304f7` and `fba8a06`, each named on its entry. Its
`LICENSE`:

```
MIT License

Copyright (c) 2026 Lovecast Inc.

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

### OpenCode

The colours of Everforest and Flexoki are read from OpenCode's `packages/ui/src/theme/themes/`. Its `LICENSE`:

```
MIT License

Copyright (c) 2025 opencode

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

## smol-toml 1.9.1 (TOML parsing)

Installed from npm (`smol-toml` 1.9.1, https://github.com/squirrelchat/smol-toml) for reading and validating
TOML configuration files. BSD-3-Clause; Copyright (c) Squirrel Chat et al. Full license is shipped with the
installed `smol-toml` package (`node_modules/smol-toml/LICENSE`).

## Lezer: @lezer/common 1.5.6, @lezer/lr 1.4.12, @lezer/highlight 1.2.5 (editor syntax parsing)

Bundled inside `public/vendor/codemirror/codemirror.js` alongside the Lezer language grammars brought by the
`@codemirror/lang-*` packages (`public/vendor/README.md`). MIT; Copyright (C) 2018 by Marijn Haverbeke and others.
Full license: `public/vendor/codemirror/LICENSE`.

## xterm.js 6.0.0 and its addons (the terminal)

`public/vendor/xterm/` holds `@xterm/xterm` 6.0.0 (`xterm.mjs`, `xterm.css`) and its addons `@xterm/addon-webgl` 0.19.0,
`@xterm/addon-fit` 0.11.0, `@xterm/addon-web-links` 0.12.0 and `@xterm/addon-search` 0.16.0, as their packages publish
them (`public/vendor/README.md`). MIT; Copyright (c) 2017-2019, The xterm.js authors; Copyright (c) 2014-2016, SourceLair
Private Company; Copyright (c) 2012-2013, Christopher Jeffrey. Full license: `public/vendor/xterm/LICENSE`.

## CodeMirror 6 (the editor)

`public/vendor/codemirror/codemirror.js` is one ES module bundled with esbuild from `cm-entry.js` beside it: `codemirror`
6.0.2, the `@codemirror/*` packages, the `@lezer/*` packages and `style-mod`, `w3c-keyname`, `crelt` and
`@marijn/find-cluster-break`, at the versions `public/vendor/README.md` lists. MIT; Copyright (C) 2018-2021 by Marijn
Haverbeke and others. Full license: `public/vendor/codemirror/LICENSE`.

## Marked 13.0.3 (Markdown in replies and previews)

`public/final-conversation/marked.min.js` is Marked 13.0.3's distribution. MIT; Copyright (c) 2011-2024, Christopher
Jeffrey. Full license: `public/final-conversation/LICENSE-marked.md`.

## Mermaid 11.4.1 and KaTeX 0.16.11 (diagrams and math)

`public/final-conversation/diagrams.js` is Mermaid 11.4.1's distribution, its export wrapper alone changed, with the KaTeX
0.16.11 it bundles; fetched when a diagram or math is first drawn. Mermaid: MIT; Copyright (c) 2014-2024 Knut Sveidqvist
and Mermaid contributors (`public/final-conversation/LICENSE-diagrams.md`). KaTeX: MIT; Copyright (c) 2013-2020 Khan
Academy and other contributors. The notices of what else Mermaid bundles (DOMPurify, js-yaml, lodash-es, cytoscape) are at
the end of `diagrams.js`.

## ProseMirror and markdown-it (the rich message box)

`public/final-compose/prosemirror.js` is one ES module bundled with esbuild from `prosemirror-entry.js` beside it:
prosemirror-model 1.25.11, prosemirror-state 1.4.4, prosemirror-view 1.42.3, prosemirror-transform 1.12.1,
prosemirror-commands 1.7.2, prosemirror-keymap 1.2.3, prosemirror-history 1.5.0, prosemirror-inputrules 1.5.1,
prosemirror-schema-list 1.5.1 and prosemirror-markdown 1.13.2, with orderedmap 2.1.1, rope-sequence 1.3.4 and
w3c-keyname 2.2.8: MIT; Copyright (C) 2015-2017 by Marijn Haverbeke and others. markdown-it 14.1.0: MIT; Copyright (c)
2014 Vitaly Puzrin, Alex Kocharin; with linkify-it 5.0.0 (MIT; Copyright (c) 2015 Vitaly Puzrin), mdurl 2.0.0 (MIT;
Copyright (c) 2015 Vitaly Puzrin, Alex Kocharin; its `.parse()` based on Joyent's node.js `url` code, Copyright Joyent,
Inc. and other Node contributors), uc.micro 2.1.0 and punycode.js 2.3.1 (MIT; Copyright Mathias Bynens), and entities
4.5.0 (BSD-2-Clause; Copyright (c) Felix Böhm). Each package's full licence, as it publishes it:
`public/final-compose/LICENSE-prosemirror.txt`.

## The Codex CLI's `/init` prompt

`src/final-compose/init.ts`, `CODEX_INIT_PROMPT`, is the Codex CLI's own prompt for `/init`, copied whole and unchanged
from openai/codex 0.167.0, `codex-rs/tui/assets/prompt_for_init_command.md`. Apache-2.0: its
`LICENSE` is the Apache
License 2.0 given whole above ("Herdr and the Apache License 2.0"), word for word, with the copyright line of its appendix
"Copyright 2025 OpenAI". The attribution notices of its `NOTICE`:

```
OpenAI Codex
Copyright 2025 OpenAI
```

Its `NOTICE` also names code derived from Ratatui (MIT), of which nothing here is copied.

## Lucide (three icons)

The `sliders` and `settings` icons in `public/core.js` (`ICONS`) are Lucide's `sliders-horizontal` and `settings`,
copied from lucide-react 0.561.0 (`dist/esm/icons/sliders-horizontal.js`, `dist/esm/icons/settings.js`; the gear's circle
written as two arcs of the same circle); the `server` icon is Lucide's own, copied from lucide-react 0.561.0
(`dist/esm/icons/server.js`; the rectangles written as paths),
https://lucide.dev. Its licence:

```
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2023 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2025.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The MIT License (MIT) (for portions derived from Feather)

Copyright (c) 2013-2023 Cole Bemis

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

## Preact 11.2.0 (the live computer-use viewer)

`public/ui/poly-ui.js` is built from `ui/` by Vite (`npm run build:ui`) and carries Preact 11.2.0 (`preact`,
`preact/hooks`, `preact/jsx-runtime`). Its licence:

```
The MIT License (MIT)

Copyright (c) 2015-present Jason Miller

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

## Sparkle 2.10.1 (Mac app updates)

`macos/Poly` links Sparkle 2.10.1 via Swift Package Manager (https://github.com/sparkle-project/Sparkle) for signed
macOS release updates. Release builds also include Sparkle's full license file at
`Contents/Resources/licenses/Sparkle.txt`. Its licence:

```
Copyright (c) 2006-2013 Andy Matuschak.
Copyright (c) 2009-2013 Elgato Systems GmbH.
Copyright (c) 2011-2014 Kornel Lesiński.
Copyright (c) 2015-2017 Mayur Pawashe.
Copyright (c) 2014 C.W. Betts.
Copyright (c) 2014 Petroules Corporation.
Copyright (c) 2014 Big Nerd Ranch.
All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

=================
EXTERNAL LICENSES
=================

bspatch.c and bsdiff.c, from bsdiff 4.3 <http://www.daemonology.net/bsdiff/>:

Copyright 2003-2005 Colin Percival
All rights reserved

Redistribution and use in source and binary forms, with or without
modification, are permitted providing that the following conditions
are met:
1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE AUTHOR ``AS IS'' AND ANY EXPRESS OR
IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED.  IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS
OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT,
STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING
IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.

--

sais.c and sais.h, from sais-lite (2010/08/07) <https://sites.google.com/site/yuta256/sais>:

The sais-lite copyright is as follows:

Copyright (c) 2008-2010 Yuta Mori All Rights Reserved.

Permission is hereby granted, free of charge, to any person
obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

--

Portable C implementation of Ed25519, from https://github.com/orlp/ed25519

Copyright (c) 2015 Orson Peters <orsonpeters@gmail.com>

This software is provided 'as-is', without any express or implied warranty. In no event will the
authors be held liable for any damages arising from the use of this software.

Permission is granted to anyone to use this software for any purpose, including commercial
applications, and to alter it and redistribute it freely, subject to the following restrictions:

1. The origin of this software must not be misrepresented; you must not claim that you wrote the
   original software. If you use this software in a product, an acknowledgment in the product
   documentation would be appreciated but is not required.

2. Altered source versions must be plainly marked as such, and must not be misrepresented as
   being the original software.

3. This notice may not be removed or altered from any source distribution.

--

SUSignatureVerifier.m:

Copyright (c) 2011 Mark Hamlin.

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted providing that the following conditions
are met:
1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE AUTHOR ``AS IS'' AND ANY EXPRESS OR
IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED.  IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS
OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT,
STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING
IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

## The packages of `package.json`

Installed by `npm ci` into `node_modules/`, each with its own licence there: `@anthropic-ai/claude-agent-sdk` 0.3.353,
under Anthropic's terms ("© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here:
https://code.claude.com/docs/en/legal-and-compliance.", its `LICENSE.md`); `node-pty` 1.1.0, MIT, Copyright (c)
2012-2015, Christopher Jeffrey, Copyright (c) 2016, Daniel Imms, and Copyright (c) 2018 - present Microsoft Corporation;
and, for development (`npm run typecheck`), `typescript` 5.9.3, Apache-2.0, Microsoft Corp., and `@types/node` 26.6.6,
MIT, Copyright (c) Microsoft Corporation.

## atomic-editor (the Live Markdown view's lists)

`public/final-files/markdown-preview.js` copies, adapted to plain JavaScript, atomic-editor's list drawing: its bullet and
task-box widgets, list indentation and the `ListMark` and `TaskMarker` cases of `src/inline-preview.ts`, and the list
rules of `src/styles/inline-preview.css`, at commit `b6ed65f` (v0.6.2). Source: https://github.com/kenforthewin/atomic-editor.
MIT License, Copyright (c) 2026 Kenny Bergquist; the full notice is in the copied section's header comment.

## Microsoft FreeHand (Freehand mark and adapted UI patterns)

The Freehand monochrome SVG mark in `public/marks.js` is extracted from `src/freehand/web/favicon.svg` in Microsoft
FreeHand (https://github.com/microsoft/FreeHand), and Poly adapts several UI and Git snapshot patterns from it (top-layer
toast promotion, multi-scrollport find centering, selection-safe streaming Markdown patching, command-palette pointer
redraw locking, per-code-block line wrapping, and unborn nested Git repo exclusion). Its licence:

```
MIT License

Copyright (c) Microsoft Corporation.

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
