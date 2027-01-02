# Android editor layout and selection

1. Remove the mobile-only extra space above CodeMirror's first line.
2. Let the editor toolbar scroll normally on narrow screens so it does not cover editor content during selection.
3. Check the stylesheet and verify on an Android PWA: select text, choose Select All, and check both selection handles and the native Cut/Copy/Paste menu, including in a long note. Confirm normal editing and image paste still work.

## Selection investigation

- Temporarily disable line numbers on Android to test whether CodeMirror's gutter handling causes the missing native selection controls. Keep existing line-number behavior on other platforms and for long notes.
- On Android, check Select All, selection handles, Copy/Cut/Paste, normal typing and deletion, and image paste on short and long notes. Restore or revise the gutter change based on device results.
