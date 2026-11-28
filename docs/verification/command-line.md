# Command line checks

Use an installed build in a disposable desktop account or VM with a test SSH server. On macOS run the executable in `SSH Astra.app/Contents/MacOS`; on Windows run `sshastra.exe` from a Command Prompt or PowerShell window. Save a Host named `Test` and a Snippet named `Show files` (`ls -la`).

1. Run `sshastra --help` and `sshastra --version`. Both print to the terminal, exit with status 0 and open no window, also on Windows.
2. Run `sshastra open Test --password x`, `sshastra connect tester:x@example.test`, `sshastra connect example.test uptime` and `sshastra -o ProxyCommand=nc`. Each prints why it was refused and the help, exits with status 2 and opens no window, both with SSH Astra closed and running; the running window stays as it was. `sshastra open nothing-like-this` is valid: the window reports that no saved Host has that name.
3. With SSH Astra closed, run `sshastra open Test`. It starts and opens a Terminal on `Test`. Run it again while it is running: the same process opens a second Terminal and its window comes forward. Check with Activity Monitor, Task Manager or `pgrep -x sshastra` that only one SSH Astra process remains.
4. Run `sshastra connect tester@example.test:2222`, both cold and running. The window shows the same confirmation as an `ssh://` link, and the server sees no connection until you confirm.
5. With a Terminal on `Test` open, focus a Local terminal and run `sshastra snippet "Show files" --host Test`. The window asks before running and shows `ls -la`. Cancel types nothing. Run confirms, switches to the `Test` Terminal and types the command. `sshastra snippet "Show files"` with the Local terminal focused reports that no Terminal on a Host has the focus.
6. Run `sshastra` with no arguments while SSH Astra is running and its window is hidden or minimized. The window comes forward. A desktop shortcut that runs `sshastra` can therefore show the app where a global hotkey is not available, for example on Wayland.
