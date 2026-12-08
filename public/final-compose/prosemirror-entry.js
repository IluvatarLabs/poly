// ProseMirror bundled as a single ES module for the message box's rich editor. Not served directly: records how
// `prosemirror.js` beside this file was built with esbuild 0.28.2 from these package versions (licences in
// `LICENSE-prosemirror.txt`):
// prosemirror-model 1.25.11, -state 1.4.4, -view 1.42.3, -transform 1.12.1, -commands 1.7.2, -keymap 1.2.3,
// -history 1.5.0, -inputrules 1.5.1, -schema-list 1.5.1, -markdown 1.13.2; orderedmap 2.1.1, rope-sequence 1.3.4,
// w3c-keyname 2.2.8; markdown-it 14.1.0 with linkify-it 5.0.0, mdurl 2.0.0, uc.micro 2.1.0, punycode.js 2.3.1,
// entities 4.5.0.
//
//   esbuild prosemirror-entry.js --bundle --format=esm --minify --legal-comments=eof --outfile=prosemirror.js
export { Fragment, Slice } from 'prosemirror-model';
export { EditorState, Plugin, PluginKey, TextSelection, AllSelection } from 'prosemirror-state';
export { EditorView } from 'prosemirror-view';
export { baseKeymap, toggleMark, setBlockType, chainCommands, newlineInCode, exitCode } from 'prosemirror-commands';
export { keymap } from 'prosemirror-keymap';
export { history, undo, redo } from 'prosemirror-history';
export { inputRules, InputRule, wrappingInputRule, textblockTypeInputRule, undoInputRule } from 'prosemirror-inputrules';
export { wrapInList, splitListItem, liftListItem, sinkListItem } from 'prosemirror-schema-list';
export { schema, MarkdownParser, MarkdownSerializer, defaultMarkdownParser, defaultMarkdownSerializer } from 'prosemirror-markdown';
export { default as markdownit } from 'markdown-it';
