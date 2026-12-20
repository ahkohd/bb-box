# Desktops, computer use and files

## Computer use

`computer_launch` opens an app or a URL, `computer_observe` reads a
window, `computer_act` acts on it and `computer_type` types. Their
descriptions say how. Beyond those:

- A person can take control of a desktop from BB. While they hold it, every
  computer tool refuses at once; call `computer_take_control` only when they
  ask you to continue or have clearly finished. Afterwards the
  references and images from before are gone, and `computer_observe` gives
  new ones.
- A reference stays valid while its element is on screen. When it has gone,
  the tool says so, and `computer_observe` gives new references.
- When an app refuses input in the background, BB Box uses the real pointer
  or keyboard, and says so. The desktop's focus may then have moved.
- A password field's value reads as `(hidden)`, with no length, where the
  platform marks the field: `password text` on Linux, and `secure text
  field` on a device. On macOS and Windows nothing marks it, so a password
  field reads as a text field, with its value as the app gives it, such as
  a dot for each character.
- On a Wayland desktop, text that goes through the real keyboard is typed
  with a US keyboard layout. Text with a character that layout lacks, such
  as `é`, is pasted instead: BB Box puts it on the box's clipboard, presses
  Ctrl+V (Ctrl+Shift+V in a terminal), then puts the clipboard's text back,
  so an app that reads key presses, such as a game or a shortcut field,
  gets one paste. A box from an older image pastes all text. Keys and
  chords, such as `Return` or `ctrl+a`, are still pressed.
- On Windows, a window with no title gets the title "<app> (untitled)", as
  Cua reaches only windows with one: `computer_launch` names it at once, and
  `computer_windows` names it in the background and lists it on a later
  call, within about 15 s, and each says so. An app that draws everything
  itself, such as a GPUI app, has no accessibility tree: drive it with
  `computer_screenshot` and pixel actions.

## A box's files

A person opens a box's own files from the box's row, its page, or the Files tab beside the thread. That view is the box user's files, not the thread workspace: a tree, tabs, search, go to file, find in the file, and a Markdown preview. New file and New folder are icons on the tree. A row's menu creates, renames and deletes, and delete asks for confirmation. On a narrow window the tree and the open file take turns. A device box has no Files view. Switching panels keeps drafts and view state in app memory, within eight hidden workspaces and 32 MiB in total. Save before reloading the app; a released box loses that state. Agents still read and change files with `box_run`, or from the terminal.

The Files view opens one folder level first, then fills quick open in the background. Cached folders refresh quietly. Its tree is on the right on wide windows; the create menu sits beside the path. These panel calls remain unavailable to agents.
