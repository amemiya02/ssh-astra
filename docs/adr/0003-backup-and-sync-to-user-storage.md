# Backup and sync to the user's own storage

SSH Astra runs no service and has no accounts. Users can carry their data to another computer in two ways. A Backup is an encrypted file they export and restore by hand. A Sync target is storage they already own (a folder, a WebDAV address or a git repository), where every computer reads and writes one Backup-format file. Both use one encrypted format with a fixed key derivation. Synced data merges item by item against the last synced state, and the user chooses when both sides changed the same Host, Group or Snippet. Credentials never leave the system keychain, and each settings section is marked portable or local.

This reverses the roadmap's earlier "no sync" rule only for storage the user controls. We rejected a hosted service because it would need accounts, servers and a privacy policy. We also rejected plain-text sync through `hosts.json`, because a shared folder or git host would then hold every address and user name in clear text.

## What travels

A Backup and the Sync target carry the same data:

- **Groups** and **Hosts**, including each Host's Tags, Bookmarks and Port forwards. Tags and Bookmarks have no store of their own and travel inside their Host.
- **Snippets**.
- **Triggers** (theme 16): the `rules` of the `triggers` settings section, each carried as a `trigger` item by its stable `id`, not as a `setting` item. They have no local fields. Any later store joins the same way: stable ids, one item kind, a list of local fields.
- The **portable fields of portable settings sections** (table below).

Four Host fields are local. They stay on the device and are never written or overwritten: `agentAccess` (ADR 0002: authorization belongs to this computer), `openSshSource` (a link into this computer's `~/.ssh/config`), `openOnStartup` (automatic connections can run a ProxyCommand, so this computer must opt in) and `inTerminalDownloads` (accepting files a Host sends is this computer's consent, like Agent access). A Host that arrives from elsewhere starts with their defaults (Off, none, off, ask). Every other Host and Group field is portable, including `identityFile` paths, which may need fixing on the other computer. A core test serializes a fully populated Host and Group and fails on any key missing from `PORTABLE_HOST_FIELDS` / `LOCAL_HOST_FIELDS`. A new field therefore has to be classified when it is added.

Neither carries passwords, key passphrases, proxy passwords, the Backup passphrase, WebDAV passwords, Known hosts (the OpenSSH file belongs to the system and its trust is per computer), Command history, Terminal logs, Recordings, saved screens (screen history restore: they can show secrets and stay on the computer that showed them), Agent access activity, transfers or Remote edits.

## Backup file format

A Backup is a binary file with the extension `.sshastra-backup`, made of a fixed 52-byte header and then the ciphertext. All integers are little-endian.

| Offset | Size | Field | Value |
|---|---|---|---|
| 0 | 8 | magic | ASCII `SSHASTRA` |
| 8 | 2 | container version | `1` |
| 10 | 1 | KDF | `1` = Argon2id, version 0x13 |
| 11 | 4 | memory, KiB | `65536` (64 MiB) |
| 15 | 4 | iterations | `3` |
| 19 | 4 | lanes | `4` |
| 23 | 16 | salt | random |
| 39 | 1 | cipher | `1` = AES-256-GCM |
| 40 | 12 | nonce | random |
| 52 | rest | ciphertext and 16-byte tag | |

- The key is 32 bytes from Argon2id(passphrase as UTF-8, salt) with the parameters above (RFC 9106's second recommended setting). The ciphertext is AES-256-GCM over the payload, with the whole 52-byte header as associated data. Editing any header byte, including the parameters, therefore fails authentication.
- A reader accepts only these exact values. It rejects any other magic, container version, KDF, parameter or cipher before deriving a key, so a doctored file cannot make the app spend unbounded memory or time. Changing a parameter means a new container version and a reader for it.
- Files over 16 MiB are refused before decryption. A failed tag reads as "wrong passphrase or damaged file". AES-GCM cannot tell the two apart and the app does not try to.
- Exporting a Backup uses a fresh salt and nonce. A sync write reuses the salt of the file already at the target, so the derived key can stay cached for the session, and always draws a fresh nonce. A new salt is used only for the first write and after a passphrase change. With one key per salt, random 96-bit nonces stay far below AES-GCM's 2^32-message bound.
- The passphrase and the key are held in `Zeroizing` buffers. The crates are the RustCrypto `argon2` 0.6 and `aes-gcm` 0.11, which `russh` already pulls in. Passphrases need at least 8 characters and are typed twice when created.

The payload is UTF-8 JSON, the **sync document**:

```json
{
  "format": "sshastra-backup",
  "version": 1,
  "hostsVersion": 23,
  "snippetsVersion": 1,
  "writtenAt": 1764300000000,
  "writtenBy": "Studio Mac",
  "items": [
    { "kind": "group", "id": "…", "modifiedAt": 1764300000000, "modifiedBy": "Studio Mac", "value": { } },
    { "kind": "host", "id": "…", "modifiedAt": 0, "modifiedBy": "…", "value": { } },
    { "kind": "snippet", "id": "…", "modifiedAt": 0, "modifiedBy": "…", "value": { } },
    { "kind": "order", "id": "hosts:<group id or root>", "modifiedAt": 0, "modifiedBy": "…", "value": ["<host id>"] },
    { "kind": "setting", "id": "terminal.fontSize", "modifiedAt": 0, "modifiedBy": "…", "value": 13 }
  ],
  "tombstones": [{ "kind": "host", "id": "…", "deletedAt": 1764300000000, "deletedBy": "Laptop" }]
}
```

- `group` and `host` values use the HostStore schema at `hostsVersion`, minus the local Host fields. `snippet` values use the Snippet file schema at `snippetsVersion`. A reader loads them through the existing `migrate` functions by wrapping them in a store document of that version. A reader refuses `version`, `hostsVersion` or `snippetsVersion` newer than its own, with the message "made by a newer SSH Astra".
- `order` items hold sibling order, which the stores keep as list position: `groups:<parent id|root>`, `hosts:<group id|root>`, `snippets` and `triggers`. Moving a Host therefore changes one `host` item and at most two `order` items, and never its siblings' items.
- `setting` items are one per top-level field of a portable object section (`terminal.fontSize`), or one per section whose value is not an object (`homeLayout`). Local fields are left out.
- `modifiedAt` / `modifiedBy` (milliseconds, device name) are stamped by the device that writes a changed item. They serve display ("changed on Laptop, 3 Dec") and tombstone expiry only. Merging never compares clocks.
- An exported Backup has the same shape with no tombstones. A user can restore the Sync target's file as a Backup.

Ids are kept as they are, both in sync and in restore, so Jump host, Group and Snippet references stay valid. The Host list export (`sshastra-hosts`, unencrypted) keeps its current behaviour and still renews ids.

## Merge

`sync::merge(base, local, remote) -> MergeOutcome { document, conflicts, notices }` is a pure function over sync documents. The spec describes two inputs. The merge also needs the **base**, the state last merged by this device, because otherwise it cannot tell "changed on both sides" from "changed on one side" without trusting clocks. The base lives in the local `sync-state.json` as, per `kind:id`, the SHA-256 of the item's canonical JSON (keys sorted, which `serde_json::Value` already does) plus the target `revision` it came from. "Changed" means the hash differs from the base. Per item:

| Base | Local | Remote | Result |
|---|---|---|---|
| — | present | absent, no tombstone | keep local (new here) |
| — | absent | present | add remote (new there) |
| — | present | present, equal | keep |
| — | present | present, different | **conflict** |
| — | present | tombstone | **conflict** (deleted elsewhere) |
| present | unchanged | changed | take remote |
| present | changed | unchanged | take local |
| present | changed | changed, equal | keep |
| present | changed | changed, different | **conflict** |
| present | absent | unchanged | delete, write a tombstone |
| present | unchanged | absent or tombstone | delete here |
| present | absent | changed | **conflict** (deleted here, edited there) |
| present | changed | absent or tombstone | **conflict** (edited here, deleted there) |
| present | absent | absent | drop from base |

- Conflicts are offered only for `group`, `host`, `snippet` (and later `trigger`) items. For `setting` and `order` items, "both changed" takes the remote value. After the merge, every `order` list drops ids that no longer exist and appends existing siblings it lacks, so a locally added Host keeps a place.
- While a conflict is open, this device keeps its local value, the written document keeps the remote value, and the base entry stays as it was, so the item stays in conflict on later rounds. The user resolves it in Settings → Backup & sync. The answer is kept in memory and a round starts at once. "Keep this computer's" writes this computer's value, or its deletion as a tombstone. "Keep the other's" applies the other side's value or deletion here. Either way the base then equals both sides. Only moving the base would not be enough when one side deleted the item, because the tombstone would raise the conflict again.
- After the merge, a repair pass makes the result loadable. A dangling `groupId` or `parentId` moves the item to the top level, and a dangling `jumpHost` or Snippet `hostIds` entry is cleared. Loops that two devices created between them are broken: in a Jump host or Group loop, the member with the lowest id loses its reference. The repair is deterministic, so every device computes the same result, and each repair is listed in `notices`.
- Tombstones live for 90 days after `deletedAt`, and every writer prunes older ones. Deletion normally follows from the base, not from tombstones. Tombstones matter only for an item this device has no base entry for, such as after restoring a Backup or rejoining. Once a tombstone expires, such a device can bring the item back as new. We accept that.

## Sync targets

```rust
pub struct Revision(String);
pub struct Versioned { pub bytes: Vec<u8>, pub revision: Revision, pub others: Vec<Vec<u8>> }

pub trait SyncTarget: Send + Sync {
    /// `None` when the target holds no sync file yet.
    fn read(&self) -> BoxFuture<'_, Result<Option<Versioned>, SyncTargetError>>;
    /// Replaces the file only if it is still at `expected` (`None`: still absent);
    /// otherwise `Err(SyncTargetError::Conflict)`.
    fn write<'a>(&'a self, bytes: &'a [u8], expected: Option<&'a Revision>)
        -> BoxFuture<'a, Result<Revision, SyncTargetError>>;
}
```

`SyncTargetError` has the variants `Conflict`, `Unauthorized`, `Certificate`, `NotFound` (the folder or collection does not exist), `Unavailable` (for example, no `git`), `Unreachable` and `Io`, and each has its own UI copy. Every target stores one file named `sshastra-sync.sshastra-backup` and nothing else in clear text. Targets live in core (`sync::target`), with no Tauri dependency.

- **Folder** (ticket 301). The revision is the SHA-256 hex of the file. A write goes to `.sshastra-sync-<random>.tmp` in the same folder, re-reads the current file, compares its hash with `expected`, and then renames over the sync file. This catches other writers on this computer. Writers on other computers race through whatever syncs the folder, which leaves "conflicted copies". `read` therefore also returns, in `others`, every other file in the folder whose name starts with `sshastra-sync` and ends with `.sshastra-backup`. The sync round merges each of them into the main file against the same base before the main merge. Where a copy and the main file both changed an item, the main file's value is kept. A copy that cannot be decrypted is left out. A successful write deletes the copies it read, if they are unchanged.
- **WebDAV** (ticket 302). The user enters a collection URL, and the file is `<url>/sshastra-sync.sshastra-backup`. The revision is the strong ETag. `read` sends GET, where 404 means `None`. `write` sends PUT with `If-Match: <etag>`, or `If-None-Match: *` when `expected` is `None`. 412 is `Conflict`, 401/403 `Unauthorized`, 404/409 on PUT `NotFound`, and TLS verification failures `Certificate`. If the PUT response has no ETag, the target fetches it with HEAD; that revision is only recorded, since every round writes against the ETag of its own GET. Apache marks an ETag weak for the first second after a change, and a weak ETag never matches `If-Match`, so a GET that gets one waits a second and asks again (3 tries). A server that sends no ETag, or only weak ones, is refused as unsupported (`Unavailable`). A 404 on GET is checked with `PROPFIND Depth: 0` on the collection, so a missing collection is `NotFound` rather than an empty target. Redirects are not followed, and URLs carrying a user name or password are refused. Authentication is Basic. The `reqwest` crate is used with the same version and rustls/platform-verifier features as the updater's, so the app keeps one TLS stack. `http://` URLs work, with a warning that the password travels unencrypted. Requests time out after 30 s. The Docker service is Apache httpd with `mod_dav`, which honours `If-Match`.
- **git** (ticket 303). The system `git` is run with `GIT_TERMINAL_PROMPT=0` and a 60 s timeout per command. The app writes no git config, global or otherwise. Authentication is whatever the user's git already uses (SSH keys, credential helpers). The app stores no git credential. A bare mirror lives in `<app config>/sync/git`. `read` runs `git fetch --no-tags <url> +refs/heads/<branch>:refs/remotes/target/<branch>` and returns the blob `sshastra-sync.sshastra-backup` at that commit. The revision is the commit id. `write` runs `hash-object -w`, takes the parent's tree (`ls-tree`) with only that entry replaced (`mktree`), and runs `commit-tree -p <expected>` with the author and committer given as `GIT_AUTHOR_*` / `GIT_COMMITTER_*` environment variables (`SSH Astra`, `sync@sshastra.invalid`) and the fixed message `SSH Astra sync`. It then pushes `<commit>:refs/heads/<branch>` without force. A rejected push is `Conflict`. Other files in the repository are left alone. The branch defaults to `main`. When `git --version` fails, the option is disabled with an explanation. `git` runs without a controlling terminal (so `ssh` cannot ask there either), with `LC_ALL=C` so that its failures can be told apart by their messages, and with `core.hooksPath` set to the mirror's empty hooks folder, so none of the user's hooks run. When the branch exists but holds no sync file, the first write commits on top of the branch's commit, so the push is still a compare-and-swap. A push the repository itself refuses (`[remote rejected]`, such as a protected branch) is `Unauthorized`, not a conflict. Turning sync off, or setting it up again, deletes the mirror.

## Running sync

- The target configuration (`{ kind: "folder", path } | { kind: "webdav", url, username } | { kind: "git", url, branch }` plus `enabled`) is the local settings section `sync`. Each computer points at its own path to the same storage. The base, the device id (a random UUID), the cached revision, the last sync time and the last error are in `sync-state.json` in the app config directory, written atomically. The device name is the computer's host name.
- A round snapshots the local document, reads the target, decrypts, and merges. It applies the result locally, but only to stores whose data differs and only if no store changed since the snapshot (each store exposes a change counter: `HostStore::generation`, `SnippetStore::generation`, and `SettingsStore::generation` for portable sections). It then writes with `expected` = the revision it read, unless the merged items and tombstones equal the target's file. It saves the base last. A store that changed meanwhile, or a write that hits `Conflict`, starts the round over, 4 tries in all. Applying before writing means that a user's edit during the round is never answered with a conflict against their own earlier value. If the app crashes between the steps, the next round still converges, because a value equal on both sides is "changed, equal". A target without a sync file is a fresh start: the round merges against an empty base, so a deleted sync file never deletes anything. Documents written by an older app are read into the current Host and Snippet schemas before merging (`SyncDocument::at_current_versions`). When the remote document needs a newer app (`hostsVersion` or `snippetsVersion` too new), the round neither applies nor writes, and the status is "update SSH Astra on this computer".
- The result is applied through the app's existing state, so every Window's watchers fire. `HostStore` and `SnippetStore` gain a replace operation for synced data. It keeps local fields by id, validates the result (Jump host chains) and saves once. Portable settings fields are written section by section through `SettingsStore`, which sends the usual settings change events.
- Rounds run at startup, 5 s after the last change to a synced store or portable setting, every 15 minutes while the app runs, and on "Sync now". The spec names the first three. The periodic round is added so that changes from other computers show up during a long session. Failures set a status and show one notice per new kind of error. They never block or undo local work, and the next trigger tries again.
- Status reaches the UI through one `sync_watch` channel (`commands/watch.rs` pattern). The states are `off`, `idle`, `syncing`, `conflicts { count }`, `locked` (passphrase needed), `needsUpdate` and `failed { kind }`. A wrong passphrase (changed on another computer) is `failed { wrongPassphrase }`, and Settings offers to type the new one. Settings → Backup & sync shows the target, status, last sync time, conflicts and "Sync now". Palette actions: `sync.now`, `backup.export`, `backup.restore`.
- To join a target that already has a file, the user types its passphrase (checked by decrypting). The first round runs with an empty base, and its preview lists what will be added and what conflicts before anything is applied. To start on an empty target, the user creates a passphrase. Turning sync off deletes `sync-state.json` and the saved passphrase, and leaves the data in place.

## Restoring a Backup

Restoring decrypts the file and shows a preview before anything changes. The preview comes from the same merge, with Hosts that clash by name listed using the import preview's skip-or-rename choice.

- **Merge** runs `merge(empty base, local, backup)`. It adds what is new and asks about items that differ, and it never deletes.
- **Replace** makes the synced data equal to the Backup and lists what will be removed. When sync is on, the preview warns that the removals reach the other computers too.

Both ignore tombstones in the file and keep local fields and local settings sections untouched.

## Secrets

The Sync passphrase and the WebDAV password are kept in the system keychain through `CredentialVault`. When the WebDAV target refuses the sign-in (`failed { unauthorized }`), Settings offers to type the password again (`sync_set_password`); without a keychain that is also how the password returns after a restart. Two new app-wide `CredentialKind`s, like the global proxy password, give the accounts `sync-target:sync-passphrase` and `sync-target:sync-target-password`. With `NoVault` (Linux without a Secret Service), the passphrase is kept in memory for the run and asked for when a round first needs it (status `locked`). A Backup passphrase is never saved. `tests/credential_vault.rs` extends its "no credential in sshastra files" check to `sync-state.json`, the `sync` section and the decrypted payload of a Backup.

## Settings portability

Portability is declared in one table, `src-tauri/crates/sshastra-core/src/settings-portability.json` (`{ "<section>": { "scope": "portable" | "local", "localFields"?: [...] } }`), which core reads with `include_str!`. A section missing from the table is local. A Vitest test collects every `defineSection("<key>"` in `src/` (`import.meta.glob` raw) and fails on a key missing from the table. A core test does the same for the Rust `SECTION` constants. Current sections:

| Section | Scope | Local fields | Reason |
|---|---|---|---|
| `appearance` | portable | `zoom` | Zoom depends on the screen |
| `general` | portable | | Language |
| `terminal` | portable | `localShell`, `logDirectory` | Local shell ids and paths |
| `files` | portable | `remoteEditApplication` | Local application path |
| `transfers` | portable | `panelCollapsed`, `inTerminalDownloadDirectory` | UI state; a local folder |
| `connection` | portable | `agentPath`, `proxy` | Local agent socket, this network's proxy (its password is in this computer's keychain) |
| `notifications` | portable | | |
| `resources` | portable | | |
| `workspacePreferences` | portable | `closeToTray`, `verticalTabWidth` | Tray behaviour is per OS; width is geometry |
| `hostSort` | portable | | |
| `homeLayout` | portable | | |
| `triggers` | portable | | Its `rules` travel as `trigger` items by id, not as one setting |
| `layout` | local | | Panel sizes, sidebar state and the Snippet bar |
| `workspace` | local | | Open tabs |
| `windowSession` | local | | Other Windows' layouts |
| `recentHosts` | local | | Recent use |
| `recentDirectories` | local | | Recent use; paths on this computer's Hosts |
| `ignoredListeningPorts` | local | | Which listening ports this computer's Port forwards tab leaves out, by Host id |
| `hostList` | local | | Collapsed Groups |
| `shortcuts` | local | | Bindings are captured per platform |
| `globalHotkey` | local | | One chord per machine |
| `timedSend` | local | | The last interval typed |
| `loginLaunch`, `loginLaunchPreferences` | local | | OS registration |
| `agentAccess` | local | | ADR 0002 |
| `openSshSync` | local | | Writes this computer's `~/.ssh/config` |
| `updates` | local | | Per installation |
| `privacyMode` | local | | Situational, per screen |
| `sync` | local | | This computer's target |
| `triggerApprovals` | local | | Answers to "let this Trigger type into this Host?" belong to this computer |

A ticket that adds a section adds its row in the same PR.

## Considered options

- **A hosted sync service with accounts.** Rejected because of the service, the accounts and the trust it requires.
- **Last-writer-wins by timestamp.** Rejected: clocks differ between computers, and an edit made on both sides would be lost silently. Story 164 asks the user to choose.
- **One file per device in the target, merged N ways.** This avoids write races on dumb folders, but merging and tombstones become harder, and WebDAV and git already support conditional writes. We kept one file with compare-and-swap and handle a folder's conflicted copies as extra remotes.
- **Storing modification times in `hosts.json`.** Rejected: the base hashes detect changes without a Host file format change, and `modifiedAt` is stamped at write time.
- **Merging settings by whole section.** Rejected: changing the font on one computer and the cursor on another would conflict, so settings merge per top-level field.

## Consequences

- Ticket 300 builds the container, the document, `merge` (needed for the restore preview), the restore modes and the portability table. Ticket 301 builds the base state, sync rounds, folder target, status and keychain entries. Tickets 302 and 303 add only a `SyncTarget` implementation, their settings fields and copy.
- Every new store, Host or Group field, or settings section has to be classified (portable or local) when it is added. Tests enforce this.
- Users who lose the passphrase cannot open their Backups or the Sync target. The app cannot recover it.
