Mermaid 11.4.1 (including its bundled KaTeX 0.16.11).
Source: cmux reference snapshot, Resources/markdown-viewer/mermaid.min.js.
Upstream: https://github.com/mermaid-js/mermaid/releases/tag/mermaid%4011.4.1

Only the distribution's export wrapper was changed: expose Mermaid and the
existing bundled KaTeX as ES module exports. Bundled dependency notices remain
at the end of diagrams.js. This file adds 2,572,046 bytes, loaded only for math
or diagrams. KaTeX uses native MathML, with no additional fonts or CSS.

Mermaid's notice (cmux THIRD_PARTY_LICENSES.md, Mermaid entry):
Copyright (c) 2014-2024 Knut Sveidqvist and Mermaid contributors
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
