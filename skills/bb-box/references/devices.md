# iOS and Android devices

## Choosing a device box

- An `ios` box is a macOS VM with one iOS Simulator device booted, shown to
  the person in the panel. `box_list` names its devices; `device` picks one,
  such as `box_acquire({kind: "ios", device: "iPhone 17"})`, and the first
  is the default. With `wait`, `box_acquire` answers once the device has
  booted, at most 120 s, and `box_status` gives its Device lines: the
  model, its iOS and Xcode, and its state. Build and run on the host with
  `box_run`: `xcrun simctl` takes `booted` as the device, as in
  `xcrun simctl install booted App.app` and
  `xcrun simctl launch booted <bundle id>`. Build for the simulator, with
  `-sdk iphonesimulator`. The device is slim: widgets, Siri, iCloud,
  Health, Wallet and the like are off, for a quarter of the memory.
  `slim: false` turns them on, for an app that uses one of them; its first
  boot then takes about a minute more. Device Hub on the host takes the device's
  clipboard, and BB Box closes it.
- Where `box_list` says a shared iOS host is set up, an `ios` box is shared
  by default: a macOS user on a Mac or VM shared with other ios boxes, ready
  in seconds, with its own device, files and keychain, but no sudo, Homebrew
  installs or app windows, and cores and processes shared. Where no host has
  room, or you ask for another device than the first or `slim: false`, it
  is a macOS VM of its own instead; `shared: true` refuses rather than do
  that. Where no shared iOS host is set up, each `ios` box is a VM of its
  own. Servers on
  localhost in a shared box are reachable from every box on its host: start
  yours on your box's ports, from `BB_PORT_BASE`, such as Metro with
  `--port $BB_PORT_BASE`; the common dev ports are held and answer an error.
  `dedicated: true` gives the box a VM of its own, as for a build
  that needs the cores, `brew install` or sudo, an app that needs fixed
  ports, Xcode's window, another device than the first, or a project with
  its own ios image. A `size`, `cores`, `memory_gib` or `disk_gib` for an
  ios box needs `dedicated: true`: a shared box has no size, and where a
  shared iOS host is set up, a size without it is refused.
  `box_status` says where the box is, on its Where line.
- An `android` box is a Linux VM with one Android emulator device booted,
  a Pixel 8, Pixel Fold or Pixel Tablet, shown to the person in the panel.
  It has no desktop. `device` picks the model as for `ios`, and the device
  boots from its snapshot in about 3 s once the box is up. Build and run on
  the host with `box_run`, where the Android SDK is in `/opt/android-sdk`
  and `adb` reaches the device as `emulator-5554`, as in `adb install
  app.apk` and `adb shell am start -n <package>/<activity>`. Its apps and
  data stay through a stop and start of the box. If the emulator ends
  without saving, as when it crashes, BB Box boots it cold, in about 15 s,
  which keeps what Android had written to its disk: run `adb shell sync`
  after `adb install`, so a crash cannot lose the app; `box_device`'s
  `install` does that itself. Each device gets its own Android ID the
  first time it boots in a box, which takes about 25 s more, once.

## Computer use on a device

On an ios or android box the computer tools drive the device, never the
host: use `box_run` for the host.

- The device is one window, window 1. `computer_observe` gives its
  accessibility tree, with each element's identifier where the app gives
  one, as in `button "General" (id com.apple.settings.general)`. An alert
  shows inside it. Elements below or above the screen say so: scroll to
  them first. On Android the app in front comes first, then the status
  bar, then the keyboard as one element: type into a field rather than
  tapping keys. A secure text field's value reads as `(hidden)`.
- `computer_act` taps for a click and long-presses for a right click.
  Before a tap by reference it checks what is at that point, and refuses
  when something else covers the element, such as a title bar or the
  keyboard. Scroll it clear, or tap what you see by pixels.
- `scroll` swipes within the list that holds the element, a fifth of it a
  step, and stops when the list moves no further. `set_value` sets text
  fields only. Move a slider with `drag`, from x and y to `to_x` and
  `to_y` in your latest `computer_screenshot`.
- `computer_type` types what a US keyboard has as keys, and pastes the
  rest. Give `keys` such as `Return` in the same call: BB Box presses them
  once the field holds the text, and says so when it never does. `cmd` is
  the Command key on iOS; on Android `ctrl+a` selects all.
- `computer_launch` opens an app by bundle ID, package or name, such as
  `Settings`, or a URL. An app just started takes a few seconds before iOS
  shows its elements: the tool waits for them, about 4 to 6 s in all. On
  Android it takes 1 to 2.5 s.
- Web pages: iOS gives a page's elements only one point at a time, so in
  Safari, or another app showing a web page, BB Box reads the page point by
  point, in about 0.4 s, and lists its links, fields and text in a `web
  view` before the app's own controls. An element smaller than the points'
  spacing, 30 points down and a sixth of the screen across, may be
  missing: `computer_screenshot` shows the whole page. Chrome on
  Android shows a page's contents only some of the time; otherwise the
  tree has a `web view` whose value says the page is not in it.
- An app just started, such as Safari for up to 9 s after its first
  launch, can be in front before iOS shows any of its elements. Its line
  says it is still starting until then.
- A switch in a row, as in Settings, is listed at its knob, so a tap by
  reference toggles it. A tap on the row's label does nothing on iOS.
- On a shared ios box, iOS shows a change to a system setting made in
  Settings, such as Dark or Bold Text, only at the device's start: the
  setting changes, but the screen does not until `box_device` reboots the
  device. A dedicated box shows such a change at once.
- While an instrumentation test runs on an Android device, such as from
  `./gradlew connectedAndroidTest`, `computer_observe` and the actions that
  read the tree are refused in words: Android lets one client read the
  screen's elements at a time, and a read as the test starts can crash it.
  Screenshots work, and reading comes back as soon as the test ends.
- A turn or a switch of the device voids earlier references and images;
  `computer_observe` gives new ones.
- While a person has control, reading goes on, and every other computer
  tool is refused at once.

## A device's controls

`box_device` controls an ios or android box's device as the panel's toolbar
does: Home, lock and wake, rotate, light or dark, text size, location, the
status bar and the battery, install an app, switch to another model, and
reboot; on Android also Back, Recents, the network and, on the Pixel Fold,
its posture.
`box_status` lists the actions the device has. Each answer says what
changed, how long it took, and the device's state after it, read back from
the device.

- `rotate` with `turn: "left"` turns the device a quarter turn
  anticlockwise, the way the toolbar's left arrow points; `to` turns it to
  one orientation. An app that does not turn, such as an iPhone's Home
  Screen, stays upright on a device held sideways, and the screen keeps
  its size.
- `text_size` takes iOS's own content sizes, such as `accessibility-large`,
  or Android's font scales, such as 1.3, or `larger`, `smaller` and
  `default`, which is `large` on iOS and 1 on Android.
- On a shared ios box, `appearance` and `text_size` reboot the device
  after setting it, about 7 to 10 s, as iOS there shows such a change only
  at the device's start. Apps that were open are closed: open yours again.
  A dedicated box changes them at once.
- `status_bar: "clean"` shows 9:41, full signal and a full battery, for
  screenshots. `battery` on iOS changes only the status bar's picture: an
  app that reads the battery sees the Mac's. `status_bar: "live"` clears
  every override, the battery's too. On Android a clean status bar shows
  9:41, full signal and the battery as `battery` set it, and `battery` sets
  what apps read: level, and charging or not.
- `location` sets the simulated location, and clears it without both
  `latitude` and `longitude`. iOS cannot read it back, so the state shows what
  BB Box set. An Android emulator always has a location, so clearing it
  gives back the emulator's own.
- `network` on Android takes `online`, `offline` (airplane mode) or `slow`
  (474 kbit/s each way, 100 ms more on the way out), each a whole preset.
- `install` takes one `.app` in the box, built for the simulator with
  `xcodebuild -sdk iphonesimulator`, or on Android one `.apk`, or the split
  APKs of one app. An Android App Bundle (`.aab`) does not install: make
  APKs from it with `bundletool build-apks --mode=universal`.
- `posture` folds the Pixel Fold: `closed` shows its outer screen, `open`
  and `half-open` its inner one. A turn or a fold voids earlier
  screenshots and coordinates.
- `switch` changes the model. Each model keeps its own apps and settings.
- While a person has control of the box, `box_device` refuses every action
  but installing an app the device does not have.
- iOS has no Back, Recents or network control, and no iOS device folds.
  `xcrun simctl` in `box_run` does what `box_device` does not, such as
  `xcrun simctl privacy booted grant photos <bundle id>` to give an app the
  photo library, and `xcrun simctl push booted <bundle id> payload.json` to
  send it a push notification. An appearance or text size set this way
  shows in the state as changed outside BB Box, and on a shared box shows
  on the screen only after a reboot. On Android, `adb` in
  `box_run` does the same, such as `adb shell pm grant <package>
  android.permission.CAMERA`.
