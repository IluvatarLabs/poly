// CodeMirror 6 as one ES module file for the page's file tabs: the editor and its state, the
// packaged setup, the go-to-line and search commands, and the languages whose colours the page shows; and what a
// Markdown file's preview draws its text with (decorations, widgets, state fields, the syntax tree, GFM). CodeMirror
// publishes no single file, so this entry is bundled once with esbuild, beside the packages at the versions
// public/vendor/README.md names, by this command:
//
//   esbuild cm-entry.js --bundle --format=esm --minify --legal-comments=eof --outfile=codemirror.js
export { EditorView, basicSetup } from 'codemirror';
export { EditorState, Compartment, Prec, StateField, StateEffect } from '@codemirror/state';
export { keymap, Decoration, WidgetType, ViewPlugin } from '@codemirror/view';
export { gotoLine, openSearchPanel, findNext, findPrevious } from '@codemirror/search';
export { HighlightStyle, StreamLanguage, syntaxHighlighting, syntaxTree } from '@codemirror/language';
export { tags } from '@lezer/highlight';
export { javascript } from '@codemirror/lang-javascript';
export { json } from '@codemirror/lang-json';
export { css } from '@codemirror/lang-css';
export { sass } from '@codemirror/lang-sass';
export { less } from '@codemirror/lang-less';
export { html } from '@codemirror/lang-html';
export { xml } from '@codemirror/lang-xml';
export { markdown, markdownLanguage } from '@codemirror/lang-markdown';
export { sql } from '@codemirror/lang-sql';
export { python } from '@codemirror/lang-python';
export { rust } from '@codemirror/lang-rust';
export { cpp } from '@codemirror/lang-cpp';
export { java } from '@codemirror/lang-java';
export { go } from '@codemirror/lang-go';
export { php } from '@codemirror/lang-php';
export { yaml } from '@codemirror/lang-yaml';
export { shell } from '@codemirror/legacy-modes/mode/shell';
export { swift } from '@codemirror/legacy-modes/mode/swift';
export { toml } from '@codemirror/legacy-modes/mode/toml';
export { ruby } from '@codemirror/legacy-modes/mode/ruby';
export { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
export { kotlin, dart, csharp } from '@codemirror/legacy-modes/mode/clike';
