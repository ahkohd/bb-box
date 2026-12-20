# Recording a desktop or a device

`box_record` records a desktop box's screen, on Linux, macOS or Windows,
so the thread sees the work rather than a description of it. A clip holds
what happens between its start and its stop. Its answer gives a line that plays the
clip in the thread: put it on its own in your reply. The line shows a file
of the storage folder of the thread it is in, so BB Box copies the clip to
your parent threads too: a parent can pass the line on in its own report as
it is. The line takes the path as given, not an absolute path. Idle
stretches are cut by default, so a long session makes a short clip, and a
pause between steps does not reach the viewer.

- Before you start a recording, clear or dismiss notifications, and close
  windows that do not belong in the video.
- To show a test run, caption each check: before it,
  `action: "step"` with what you check, one short line ("It keeps the draft
  when saving fails"); after it, `action: "result"` with `passed` true or
  false and what you saw ("Draft kept; no error toast"). They are drawn
  over the video, a step at the top and its result under it, and listed as
  chapters under it. Each stays on screen long enough to read, even at
  speed 2 or 4. If what you check is near the top of the screen, such as a
  menu bar or a window's title, start with `position: "bottom"` so the
  captions do not cover it.
- On Windows, BB's Keep Awake opens a "Windows PowerShell" window over the
  desktop when the box joins BB and each time BB restarts there, such as
  after a resume. Minimise it with the computer tools before you record;
  closing it ends Keep Awake, and BB opens another. If typing seems to go
  nowhere on Windows, that window may have taken the focus.
- On an ios or android box, `box_record` records the device's own screen,
  not the host's desktop: the device in its frame, turning as it turns, with
  each touch shown as a circle. The captions sit in a band above the device,
  or below it with `position: "bottom"`, so they never cover the app. No
  viewer needs to be open. Where the device restarts or its server restarts
  during a recording, the clip holds the last picture and says so.
- The clip is made in the box with ffmpeg. Where the box has none fit for a
  clip, such as an Android box or an iOS box on a shared Namespace Mac,
  `start` first fetches BB Box's own ffmpeg into the box user's home: about
  10 seconds on Android and 2 on a Mac, once per box. If it cannot, `start`
  says why and the device does not record; on a desktop it records but says
  the clip will have no step captions. A desktop with no ffmpeg at all is
  refused at the start.
