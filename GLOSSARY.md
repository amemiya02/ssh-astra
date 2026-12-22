# SSH Astra

A modern desktop SSH/SFTP client with saved Hosts, Terminals, and File panels.

## Language

### Hosts and connections

**Host**:
A saved, named set of connection settings (address, port, user, authentication, jump host) that the user opens to start working on a machine.
_Avoid_: Session, server, profile

**Quick connect**:
Opens a Terminal directly from an SSH address entered in Home or the command palette.

**Temporary Host**:
The in-memory connection settings created by Quick connect. It is discarded when its last tab closes.
_Avoid_: Ad-hoc connection, session

**Group**:
A user-defined folder that organizes Hosts in the host list.
_Avoid_: Folder, category

**Group defaults**:
The user, port, Jump host, proxy, keepalive, colour scheme and Tags a Group gives the Hosts inside it, at any depth. A Host that leaves one of these blank inherits it from the nearest Group that sets it, else from the global setting.
_Avoid_: Group settings, template

**Tag**:
A user-defined label used to find and filter Hosts. A Host can have up to ten Tags and can share Tags with Hosts in any Group.

**Jump host**:
A Host that a connection is tunnelled through to reach another Host.
_Avoid_: Bastion, proxy, gateway

**Connection**:
One live, authenticated SSH transport to a Host; it carries every Terminal and File panel opened on that Host.
_Avoid_: Session, link

**Connection health**:
How a live Connection's server answers: normal, slow (an answer took 500 ms or more, a request has waited that long, or typed characters echo that late) or unresponsive (a request has waited 3 s with no answer while the transport has not failed). Only shown, never acted on: the keepalive limit decides when a Connection drops. Past that limit a Connection is suspected lost and probed for a grace period (10 s); an answer keeps the original Connection and its shells, otherwise it is dropped and its Terminals reconnect.
_Avoid_: Connection quality, link status

**Port knocking**:
A Host option: an ordered list of ports (TCP or UDP) the app knocks on, with a wait after each, before it opens the SSH connection, so a firewall opens the SSH port. Only for a Host this computer dials itself (the first hop, without a proxy).
_Avoid_: Port sequence, knock-knock

**X11 forwarding**:
A Host option: windows of graphical programs started in the Host's Terminals open on this computer's X server. Always trusted forwarding (`ssh -Y`): such a program can do whatever a local X11 program can, so it is off by default.
_Avoid_: X forwarding, remote desktop

**Idle keepalive**:
A Host option for shells that log out when left idle (`TMOUT`): after a quiet interval at an empty prompt Shell integration found, the app types an empty line whose echo and repeated prompt it hides, so the screen and history stay as they were. Never while something is typed, a full-screen program or a password question shows, or tmux view, Broadcast, Browse mode or an In-terminal transfer has the shell.
_Avoid_: Keepalive (that is the Connection's own SSH keepalive), anti-idle

**Connection details**:
The timed record of a remote Terminal's current Connection: each step of each hop with its result, the questions asked and how they were answered (never what was typed), state changes and the final error. Kept in memory only and started over when the Connection drops; addresses show their stand-ins in privacy mode.
_Avoid_: Connection log, debug log

**SSH key**:
A private key file in this computer's `~/.ssh` and its public half. The app can create one and copy or install the public half; the private half never leaves the file.
_Avoid_: Identity, certificate (that is an OpenSSH user certificate)

**Key sign-in setup**:
Adding an SSH key's public half to a Host's `authorized_keys`, checking on a separate Connection that the server accepts that key alone, and only then switching the Host to it. If the server refuses the key, the Host's settings stay as they were.
_Avoid_: ssh-copy-id, key deployment, passwordless login

**Known host**:
A server identity (host key fingerprint) the user has accepted, shared with the system's OpenSSH `known_hosts`.
_Avoid_: Trusted host, fingerprint cache

### Working surfaces

**Window**:
An application window with its own tabs, sidebar, and focus. Hosts, settings, Connections, transfers, and Port forwards are shared across Windows.

**Focus mode**:
A state of one Window that hides the nav rail, the sidebar, the File panel and the status bar, leaving only the tabs and Terminals; leaving it brings each part back as it was. The Window keeps it with its layout. Broadcast, browse mode, Agent access and a Two-stroke shortcut's wait stay in view while it is on.
_Avoid_: Zen mode, distraction-free mode, full screen

**Two-stroke shortcut**:
A keyboard shortcut of two key presses: a first chord (the leader), then one more key within a short wait. Nothing typed during the wait reaches a Terminal.
_Avoid_: chord, key sequence, prefix key

**Global hotkey**:
One key combination for the whole computer that shows or hides SSH Astra from any app, off until the user records one. It is never a Two-stroke shortcut, and the system or another app can own its keys.
_Avoid_: global shortcut, system shortcut, quake key

**Terminal**:
One interactive shell running over a Connection, shown as a tab or a split pane.
_Avoid_: Session, console, shell tab

**Durable Terminal**:
A Terminal whose shell keeps running on the Host while the app is detached from it, after a dropped Connection or after the app quits, so the user can attach to the same shell again and see what it printed meanwhile. It is attached, detached or ended. It is turned on per Host.
_Avoid_: Persistent session, tmux session, screen session

**tmux view**:
The tabs and panes a Terminal's tmux windows and panes become once the user starts tmux in control mode (`tmux -CC`) in it. While it lasts, tmux's output goes to them instead of the Terminal's own screen, and what is typed into that Terminal does not reach tmux; what the user does to those tabs and panes (split, close, rename, resize, rearrange, focus) is done by tmux; it ends when tmux leaves control mode or the Connection drops (a Durable Terminal's shell keeps it). The tmux session itself keeps running on the Host: after a drop or a restart the new shell attaches to that same session again, when tmux still has it, and its tabs come back where they were.
_Avoid_: tmux integration, control mode tab

**Agent access**:
Allows a local external MCP client to observe selected open Terminals on saved Hosts and, with Approval required, ask the user to review individual command proposals and file writes. It is off by default and enabled per Host.
_Avoid_: AI assistant, automation

**Sensitive path**:
A remote path Agent access never lists, reads or writes, whatever a Host's level: private keys, cloud and service credentials, password stores, shell history and the app's own data on the Host. The list is fixed in the app.
_Avoid_: blocked path, secret path

**Write backup**:
The copy of a file that an approved Agent access write replaced, kept on that Host in the app's own folder for a limited number of copies and days. Only the user restores it, from the activity log. If the copy cannot be made, the write does not happen.
_Avoid_: snapshot, undo file

**Snippet**:
A saved command, optionally with variables, that the user can send to a Terminal. A variable is text, a choice or a secret (never shown or kept in Command history); context variables are filled in from the Terminal (Host address, username, directory, selection, clipboard, date). Values are quoted for the target shell. A multi-step Snippet is a list of steps (send text, press a key, wait for output or for the command to finish, ask the user) run in one Terminal only: never through Broadcast or on several Hosts. A single-step Snippet can also run on several Hosts (checked Hosts, a Group or a Tag) without a Terminal: each Host runs its own copy of the command over its Connection, a few Hosts at a time and each within a time limit, and the results view lists each Host's output and exit code or why it failed. The Snippet bar is a row of chosen Snippets below every Terminal of a Window, each a button that runs it.
_Avoid_: Macro, script, quick command

**Command history**:
Command lines the app records locally for each saved Host after the user runs them in a Terminal, each with how often and when it last ran. A line unused for longer than the retention period (a year by default) is forgotten. Inline suggestions and the history list put lines starting with what was typed first, then weigh uses against how long ago; a command that deletes, formats or powers off is never suggested.
_Avoid_: Shell history, which belongs to the shell

**Recent directory**:
A directory a saved Host's shell stayed in for a few seconds, as its remote Terminal reported it, or that its File panel or SFTP tab showed for as long. The app keeps the last 20 per Host on this computer (never in a Backup, cleared when the Host is deleted, none for Temporary Hosts); the command palette offers them for the focused Terminal to `cd` to, and the File panel's path bar to go to, except in privacy mode.

**Linked browsing**:
An SFTP tab's local and remote columns moving together: entering a folder on one side enters the folder of the same name on the other, and going up goes up as far. Jumps elsewhere (path bar, bookmarks, home) move one side only. When the other side has no such folder it pauses and says so until the user resumes it. Its switch sits on the divider between the columns and is saved with the tab.
_Avoid_: Sync browsing, which suggests copying files

**Command mark**:
The place of one executed command in a Terminal's screen history: its prompt, command line, directory, where its output starts and ends, its start and end times and its exit code. It comes from Shell integration, or from prompt markers (OSC 133 / 633) the user's shell already sends for other terminals, and goes away when its lines are trimmed from the screen history. Without either, pressing Enter off the start of a line records a low-confidence mark that only command jumps use. Its command line is trusted only when Shell integration's marker carried the shell's check value (a random value new for every hook typed in); output can draw any other marker, so Run again asks before typing an untrusted command line.
_Avoid_: Block, cell

**Folded command**:
A finished command whose output rows are taken out of the Terminal's screen, leaving its prompt and command line and one labelled row that unfolds it. Search and selection skip the hidden rows; copying its output still gives all of it.
_Avoid_: Collapsed block

**Time column**:
A column at a Terminal's left edge, off by default, giving each row the time its output arrived: the time of day, or how long after the command above it started. Rows shown again from a restored, moved or replayed screen have no time.
_Avoid_: Timestamps, which a Terminal log may add to its lines

**Fix suggestion**:
A command line (or, for a merge request link, a page) the app offers after a command fails in a common way: a taken port, a push with no upstream branch, a misspelled command or subcommand. Taking it only fills the command line; the user runs it.
_Avoid_: Quick fix, autocorrect

**Path link**:
A file path in Terminal output (a compiler error's `path:line:column`, a traceback, a search result, a diff header) that the app underlines once it has checked the file or folder exists. A relative path is taken from the directory of the command that printed it. In a remote Terminal a click shows it in the File panel and Cmd/Ctrl-click starts a Remote edit; in a Local terminal a click shows it in the system file manager and Cmd/Ctrl-click opens it.
_Avoid_: File link, which could be a URL

**Trigger**:
A user's rule that runs an action when a line of Terminal output matches a text or regular-expression pattern: highlight the match, send a notification, show a hint at the end of the line or type text into the Terminal. A Trigger that types asks once per Host before its first send. It can apply to every Terminal, to the Hosts with one of chosen Tags, or to chosen Hosts, and after firing waits its cooldown before firing again in the same Terminal. Output written back while a moved tab's screen is restored never fires one.
_Avoid_: Automation, watcher, alert rule

**Screen select**:
A keyboard way to copy from a Terminal: a shortcut labels the URLs, paths, addresses, hashes and other text worth copying on the screen with one or two letters; typing a label copies that text, and typing it with Shift pastes it too.
_Avoid_: Hint mode, quick select

**Browse mode**:
A read-only state of one Terminal: its output keeps arriving but the view holds still, a keyboard cursor moves, selects and copies, and nothing typed or sent by the app reaches the shell until the user leaves it, which shows the newest output.
_Avoid_: Copy mode, scroll lock, read-only mode

**Local echo**:
Characters typed at a remote shell prompt, shown faded before the Host echoes them back, turning normal when the echo matches and disappearing when it does not. It only shows what the user typed; what reaches the shell is unchanged.
_Avoid_: Typeahead, predictive echo

**Command outline**:
The Commands tab beside a remote Terminal: a list of that Terminal's Command marks, newest first, to filter by command line, jump to, copy from or run again.
_Avoid_: Command history, which is saved per Host; command list, blocks panel

**Local terminal**:
A Terminal running a shell on the user's own machine, with no Connection.
_Avoid_: Local session

**Terminal log**:
A local plain-text file of a Terminal's output while logging is active. The same file continues across a remote Terminal's reconnections. Its name comes from a template, its lines may start with their time, and the app deletes its own logs past the kept days or total size.
_Avoid_: Session log

**Output offset**:
The position of a byte in a Terminal's output, counted from 0 when the Terminal opens and continuing across its reconnections. A screen that shows everything before an offset asks for the output from that offset on; output the app no longer holds is reported as missing.
_Avoid_: Sequence number, cursor

**Saved screen**:
A Terminal pane's screen and scrollback, kept on this computer while its output pauses and shown again when the app restarts (screen history restore), before the pane's new shell or its Durable Terminal's output from where the screen ends. Never kept in privacy mode, deleted with its pane (once a closed tab can no longer be reopened), never part of a Backup.
_Avoid_: Session restore, snapshot (in UI copy)

**Stand-in address**:
What privacy mode shows in place of an address: one of the same family from the ranges reserved for documentation (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32, names under example.com), the same for the same address everywhere for the whole run, never saved. Terminal screens are not rewritten.
_Avoid_: Fake address (in UI copy), masked address

**Recording**:
A timed record of a Terminal's output and size changes that can be replayed with an asciicast player.
_Avoid_: Session recording, capture

**Broadcast**:
Sending the focused Terminal's keyboard input or paste to every running Terminal of one Broadcast group: the focused Terminal's tab, its Window, or a named group it belongs to. It pauses while a recipient asks for a password or when the user pauses it, until the user resumes it; a Terminal that reconnects stays out of it until the user rejoins it.
_Avoid_: Sync input, multi-exec

**Broadcast group**:
The Terminals a Broadcast reaches. "This tab" and "This window" are the two preset groups; the user can also put Terminals into named groups, which belong to their Window and are saved with its layout. A Terminal is in at most one named group and leaves it when it closes or its tab moves to another Window; a group with no Terminals is gone.
_Avoid_: Broadcast scope, sync group

**Timed send**:
Typing a text into chosen Terminals one line at a time, each followed by Enter, with a set interval between lines; it can be stopped, and a Terminal whose Connection drops never gets the rest.
_Avoid_: Slow paste, macro

**File panel**:
The SFTP file browser beside a Terminal, browsing the same Host over the same Connection.
_Avoid_: SFTP browser, file manager, explorer

**Resource panel**:
The Resources tab beside a remote Terminal shows its Host's CPU, load, memory, swap, disks, network, and uptime, and, while expanded, its processes (which it can send signals to), its Docker containers and its NVIDIA GPUs.
_Avoid_: Monitor, dashboard

**Bookmark**:
A directory saved on a Host so the user can jump to it from the File panel.
_Avoid_: Favorite, pinned folder

**Remote edit**:
A file from a Host opened in the local editor with automatic upload on save. File panels editing the same path on that Host share the Remote edit until the last one closes it. When the remote file changes before an upload, the user can open the remote version as a separate Remote edit while keeping the local changes.
_Avoid_: Download, transfer

**Staged drag out**:
Remote files or folders released outside the Window that no file promise carries (folders, several entries, anything on Linux) are downloaded into a temp folder of this run, then dragged from the File panel's drag-out row to the desktop or a file manager as local copies. The copy is deleted when the row is discarded or the app exits.
_Avoid_: Drag to desktop, export

**Auto-upload**:
A local folder whose changes a File panel copies to the folder it showed when the user turned it on: changed and new files are uploaded, renames are renamed on the Host, deletes stay local. One per File panel; it stops when the panel closes or its Connection drops and stays off until the user turns it on again.
_Avoid_: Sync, mirror

**Elevated file access**:
Reading and writing a Host's files as another user, usually root, with `sudo` on that Host granting the access. It applies either to a whole File panel or to one Remote edit save. The user enters the `sudo` password every time Elevated file access starts, and the app never keeps it. Agent access never uses Elevated file access.
_Avoid_: Root mode, sudo SFTP

**Limited file access**:
How the File panel, transfers and Remote edit reach a Host whose server has no SFTP: folders are listed with `ls`, files are copied with `scp`, and file operations are shell commands. It is used only when the server refuses SFTP, never after a timeout. A stopped transfer starts over, and there is no name search, compression or packed folder transfer. The File panel says when it is in use.
_Avoid_: SCP mode, fallback mode

**Folder comparison**:
A list of how a folder on this computer and a folder on a Host differ, entry by entry: only on one side, a different size or modification time, a file on one side and a folder on the other, or the same. Contents are not read. Entries the transfer exclude patterns match are left out.
_Avoid_: Diff, folder sync

**Sync (of a Folder comparison)**:
Copying the checked entries of a Folder comparison one way (upload or download) or both ways, where the newer file wins, as one batch of transfers. Deleting what is only on the destination is off unless asked for and confirmed. A file on one side and a folder on the other is never synced.
_Avoid_: Mirror, backup

**Port forward**:
A saved rule on a Host that tunnels traffic through its Connection. The available kinds are local, remote, SOCKS5, and HTTP CONNECT. A rule marked "start when connected" (auto-start) runs whenever its Host connects. Its listening port may be an automatic port (saved as 0): this computer, or the server for a remote rule, chooses one each time it starts. An on-demand rule (not remote) listens with no Connection ("waiting") and connects when a program arrives, letting the Connection go once idle; its auto-start means it starts when the app opens.
_Avoid_: Tunnel, port mapping

**Connect only**:
Connecting to a Host without opening a Terminal: the Connection stays open (with its auto-start Port forwards) until the user disconnects it.
_Avoid_: Background connection, headless session

### Carrying data between computers

**In-terminal transfer**:
A file transfer started by a command on the Host (`tsz` / `sz` download, `trz` / `rz` upload) and carried through the Terminal's own byte stream, not over SFTP. While it runs, the Terminal shows progress text instead of its output, and Ctrl-C stops it. A download starts only once the user accepts it, each time or by the answer kept for the Host.
_Avoid_: Zmodem transfer

**Backup**:
A passphrase-encrypted file (`.sshastra-backup`) holding the Hosts, Groups, Tags, Bookmarks, Port forwards, Snippets, Triggers and portable settings, without any credentials. Restoring one merges (adds what is new, asks about what differs) or replaces, after a preview.
_Avoid_: Export (that is the unencrypted Host list export)

**Sync target**:
A location the user owns where several computers share one Backup: a folder, a WebDAV address or a git repository. Each computer merges its changes into it item by item, against what it last merged; an item changed on two computers waits for the user to choose.
_Avoid_: Cloud, account

**Portable setting**:
A setting that travels in a Backup and through a Sync target. Every other setting is local to the computer it was made on.
_Avoid_: Synced setting, global setting
