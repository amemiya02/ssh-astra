---
name: SSH Astra
description: A themeable SSH workstation in the Termius/Warp mould, where one theme recolours the chrome and the Terminal together.
colors:
  ground: "#f4f6fa"
  sidebar: "#eceff5"
  surface: "#ffffff"
  raised: "#ffffff"
  foreground: "#151a26"
  muted-foreground: "#566175"
  border: "#dfe4ed"
  primary: "#2d62d8"
  primary-foreground: "#ffffff"
  success: "#1f8a4c"
  warning: "#a86a00"
  destructive: "#c4372f"
  muted: "#e5e7ec"
  accent: "#dde0e5"
  input: "#bdc0c7"
  selected: "#2d62d824"
  overlay: "#151a264d"
  terminal-background: "#ffffff"
  terminal-foreground: "#2b2f37"
  ansi-red: "#c4372f"
  ansi-green: "#1f8a4c"
  ansi-yellow: "#946200"
  ansi-blue: "#2f5fd0"
  ansi-magenta: "#a33ea1"
  ansi-cyan: "#12808f"
  ground-dark: "#0e121b"
  sidebar-dark: "#0a0d14"
  surface-dark: "#131825"
  raised-dark: "#1a2132"
  foreground-dark: "#e3e7f0"
  muted-foreground-dark: "#98a2b8"
  border-dark: "#222a3b"
  primary-dark: "#6f9cf6"
  primary-foreground-dark: "#0a1020"
  success-dark: "#5fc98a"
  warning-dark: "#e0b45a"
  destructive-dark: "#f0707a"
  muted-dark: "#181c25"
  accent-dark: "#1d212b"
  input-dark: "#353a43"
  selected-dark: "#6f9cf624"
  overlay-dark: "#0a0d14b8"
  terminal-background-dark: "#0b0f17"
  terminal-foreground-dark: "#d9dce3"
  ansi-red-dark: "#f07178"
  ansi-green-dark: "#6fcf8f"
  ansi-yellow-dark: "#e0b45a"
  ansi-blue-dark: "#7aa2f7"
  ansi-magenta-dark: "#d08bd8"
  ansi-cyan-dark: "#66c7d4"
typography:
  title-dialog:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, \"Noto Sans\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: "22px"
  title-empty:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, \"Noto Sans\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: "22px"
  title-panel:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, \"Noto Sans\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: "20px"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, \"Noto Sans\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "20px"
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, \"Noto Sans\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif"
    fontSize: "11.5px"
    fontWeight: 400
    lineHeight: "16px"
  monogram:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", system-ui, \"Noto Sans\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif"
    fontSize: "11px"
    fontWeight: 600
    lineHeight: 1
  mono-address:
    fontFamily: "ui-monospace, \"SF Mono\", \"JetBrains Mono\", Menlo, Consolas, \"Liberation Mono\", monospace"
    fontSize: "11.5px"
    fontWeight: 400
    lineHeight: "16px"
  mono-terminal:
    fontFamily: "ui-monospace, \"SF Mono\", \"JetBrains Mono\", Menlo, Consolas, \"Liberation Mono\", monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.2
rounded:
  sm: "6px"
  md: "8px"
  lg: "10px"
  xl: "14px"
spacing:
  gutter: "6px"
  nav-rail: "48px"
  sidebar: "248px"
  chrome-row: "34px"
  tab: "28px"
  status-bar: "24px"
  icon-button: "26px"
  rail-button: "36px"
  host-row: "30px"
  host-card: "56px"
components:
  nav-rail:
    backgroundColor: "{colors.sidebar}"
    textColor: "{colors.muted-foreground}"
    width: "48px"
  rail-button:
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.lg}"
    size: "36px"
  rail-button-hover:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.foreground}"
  rail-button-current:
    backgroundColor: "{colors.selected}"
    textColor: "{colors.primary}"
  tab:
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.lg}"
    height: "28px"
    padding: "0 4px 0 10px"
  tab-active:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.lg}"
    height: "28px"
  terminal-panel:
    backgroundColor: "{colors.terminal-background}"
    textColor: "{colors.terminal-foreground}"
    rounded: "{rounded.lg}"
  file-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.lg}"
  host-row:
    textColor: "{colors.foreground}"
    rounded: "{rounded.lg}"
    height: "30px"
    padding: "0 32px 0 8px"
  host-row-selected:
    backgroundColor: "{colors.selected}"
  host-card:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.lg}"
    height: "56px"
    padding: "0 36px 0 12px"
  host-card-hover:
    backgroundColor: "{colors.accent}"
  status-bar:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.muted-foreground}"
    typography: "{typography.label}"
    height: "24px"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.md}"
    height: "32px"
    padding: "0 12px"
  button-outline:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.md}"
    height: "32px"
    padding: "0 12px"
  button-ghost-hover:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.md}"
  button-destructive:
    backgroundColor: "{colors.destructive}"
    textColor: "{colors.ground}"
    rounded: "{rounded.md}"
    height: "32px"
  icon-button:
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.md}"
    size: "26px"
  icon-button-hover:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.foreground}"
  input:
    textColor: "{colors.foreground}"
    rounded: "{rounded.md}"
    height: "36px"
    padding: "4px 12px"
  menu:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.md}"
    padding: "4px"
  tooltip:
    backgroundColor: "{colors.foreground}"
    textColor: "{colors.ground}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "6px 12px"
  dialog:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.xl}"
    padding: "24px"
    width: "512px"
  theme-card:
    textColor: "{colors.foreground}"
    rounded: "{rounded.lg}"
    padding: "6px"
  theme-card-checked:
    backgroundColor: "{colors.selected}"
---

# Design System: SSH Astra

## Overview

**Creative North Star: "One theme, the whole workstation"**

SSH Astra plays the category standard straight: the Termius / Warp / WindTerm workstation. A 48px nav rail on the far left, a Host vault (a 248px Host list column and Home's choice of cards or rows), compact pill tabs, Terminals that fill the stage with the File panel docked beside them, and a dense 24px status bar. Nothing about the layout tries to be novel; the craft is in density, alignment and state.

The identity is the theme model. Thirteen whole-window themes ship, and a theme is never just a Terminal scheme: it names the ground, sidebar, surface, raised layer, text, muted text, border, accent and state colours of the chrome *and* the Terminal's 16-colour palette, and every other token derives from those. Switching theme recolours the window and the open Terminals that follow it in one frame; hovering a theme in the gallery previews it live across the whole window before a click commits. Host monograms and tab marks take their colour from the active theme's ANSI hues, so each Host keeps a stable identity that still belongs to whatever theme is painted.

Density is desktop density: 13px body, 26px icon buttons, 28px tabs, 30px Host rows, 24px status bar. Light and dark are equal citizens; the default follows the OS appearance, with a separately chosen light theme and dark theme. The world replaces the earlier "lit sheet on a tinted desk" system: there is no grey desk with floating white sheets any more, and no single fixed palette.

**Key Characteristics:**
- Thirteen whole-window themes; one theme paints chrome and Terminal together.
- Twelve named roles per theme plus a full Terminal palette; everything else is derived in `src/index.css`.
- Rail and Host list share the sidebar colour; tabs, gutters and status bar sit on the ground.
- Work panels are flush, bordered and 10px rounded; they do not float on shadows.
- Host identity is an ANSI hue (monogram tile, tab underline); Connection state is green, amber, red.
- System UI sans at 13px; mono only where characters must be exact.

## Colors

Every colour is a role in a theme, not a fixed value: the frontmatter carries Astra Light (unsuffixed) and Astra Dark (`-dark`), the two defaults; the other eleven themes live only in `src/theme/themes.ts`.

### The theme model
`src/theme/themes.ts` defines each `AppTheme` as `{ id, name, appearance, ui, terminal }`. `applyTheme` (`src/theme/theme.ts`) writes `ui` onto `<html>` as `--ui-*`, the Terminal's background and foreground as `--terminal-*`, the six chromatic ANSI hues as `--ansi-*` and their computed ink as `--ansi-*-ink`, toggles `.dark` for dark themes, sets `color-scheme` and `data-theme`.

The twelve `ui` roles:
- **Ground** (`ground`): the window behind everything: tab strip, gutters, status bar, Home's Host cards, the base of a destructive button's text.
- **Sidebar** (`sidebar`): the nav rail and the Hosts, Port forwards and Snippets column, one continuous strip. In dark themes it is the deepest colour, and the source of the scrim and overlay shadow.
- **Surface** (`surface`): work panels (File panel, Home, Settings), the active tab, outline buttons, segmented-control thumbs.
- **Raised** (`raised`, the `popover` token): menus, dialogs, the command palette, drag previews.
- **Foreground** and **Muted foreground** (`foreground`, `mutedForeground`): text and secondary text (addresses, counts, hints, status bar, inactive tabs, rail icons at rest).
- **Border** (`border`): every 1px panel, tab, card, divider and status-segment rule.
- **Primary** and **Primary foreground** (`primary`, `primaryForeground`): the accent. Primary buttons, the focus ring (`ring`), the app mark, folder icons, the rail's pressed-view bar, the checked theme card.
- **Success**, **Warning**, **Destructive** (`success`, `warning`, `destructive`): Connection state and destructive actions only.

The `terminal` palette has background, foreground, cursor, cursor text, selection and all 16 ANSI colours. xterm uses hex values, with optional alpha on the selection background. `src/theme/terminal-themes.ts` lists the app themes' Terminal palettes, Ember, and 20 additional palettes from iTerm2-Color-Schemes. The global colour scheme applies to every Terminal that follows it. Hosts can pin a scheme in the advanced options. “Match app theme” uses the Terminal palette from the current app theme, including gallery previews.

Settings → Terminal imports XML and binary `.itermcolors` files through the system file picker. The imported palette uses the exported colours from iTerm2's active mode as a single choice. Imported palettes are stored with Terminal settings and appear in both the global and Host pickers. Removing a selected palette returns the global choice to “Match app theme” and any Host using it to the global choice. Terminal colour schemes affect the Terminal surface, and the app theme controls the chrome and Host colours. The collection, palette authors and parser notices ship in `terminal-palette-notices.txt`.

### Derived tokens
Computed in `src/index.css` with `color-mix(in oklab, ...)`; never stored in a theme:
- **Muted** (`muted`): foreground 6% over ground. Quiet fills: path bar, fingerprint block, segmented track.
- **Accent** (`accent`): foreground 9% over ground. Hover and pressed fills (rows, cards, ghost and icon buttons, pressed toggles).
- **Input** (`input`): foreground 22% over ground. Field strokes.
- **Selected** (`selected`): primary at 14% over transparent. Selected Host row, current rail destination, checked theme card.
- **Overlay**: foreground 30% (light) or sidebar 72% (dark). The dialog scrim.
- **Destructive foreground**: the ground colour, so text reads on light and dark red fills alike.
- **Host hue tile**: an ANSI hue at 15% (`bg-ansi-*/15`) with an icon or initials in `--ansi-*-ink`. The tile uses the selected icon, then the detected operating system's icon, then the Host's initials. `monogramInk` (`src/theme/monogram-ink.ts`) blends the hue with the theme's text colour (keeping at least 30% hue, pushing towards black or white only when the text colour is too dull) until it reaches 4.6:1 over the ground, sidebar, active tab surface, raised layer and hover and selection fills.

### The thirteen themes
Light: **Astra Light** (cool blue-grey ground, white panels and Terminal, Astra blue), **GitHub Light** (GitHub's neutral greys and blue), **Catppuccin Latte** (lavender-grey pastel, Terminal on the ground colour), **Solarized Light** (warm cream base3 surfaces, blue accent).
Dark: **Astra Dark** (blue-black ink, the Terminal a step deeper than the ground, soft periwinkle accent), **Tokyo Night** (indigo night, periwinkle accent), **One Dark** (Atom's slate grey, sky blue), **Nord** (arctic slate, frost cyan accent), **Catppuccin Mocha** (deep violet-grey pastel, mauve-blue), **Dracula** (purple-grey, violet accent, neon state colours), **Gruvbox Dark** (warm brown-black, retro aqua accent), **Solarized Dark** (deep teal base03, blue accent), **GitHub Dark** (GitHub's near-black dimmed blue).
Pickers list light themes first, then dark, Astra's own at the head of each (`appThemeList`).

### Named Rules
**The Twelve Roles Rule.** A theme is exactly the twelve `ThemeUi` roles plus a complete Terminal palette, all `#rrggbb`. A new colour need is a role derived in `src/index.css` from those variables, never a literal in a component and never a thirteenth role added to one theme only. Literal hex lives in the theme and Terminal palette definitions under `src/theme`.

**The AA Rule.** Every app theme passes WCAG AA (4.5:1), enforced per theme by `src/theme/themes.test.ts`: foreground on ground, surface and raised; muted foreground on surface and ground; primary foreground on primary; Terminal foreground on Terminal background. A theme port that fails is adjusted until it passes, not exempted. Monogram ink is held to 4.6:1 on every tile backing. Command mark colours are held to 3:1 (non-text) on the theme's Terminal background.

**The One Accent Rule.** Primary marks what is primary, current, checked or focused. It is not decoration, not a heading colour and not a state colour.

**The State Colour Rule.** Green means connected, amber means connecting or reconnecting (and pulses), red means disconnected, failed, or host key mismatch. They appear wherever a Host appears (Host row, Host card, tab, status bar) and are used for nothing else. State is never colour alone: an `sr-only` label, tooltip or text names it.

**The Hue Is Identity Rule.** A Host uses its selected ANSI hue (red, green, yellow, blue, magenta, cyan) or a stable FNV-1a hash of its id. `hostHue` resolves the hue, and `--ansi-*` tokens let every theme recolour it. Hue says *which* Host; it never says Connection state.

## Typography

**Body Font:** the system UI stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "Noto Sans", "PingFang SC", "Microsoft YaHei", sans-serif`). Traditional Chinese uses PingFang TC, Microsoft JhengHei, and Noto Sans CJK TC for its CJK fallbacks.
**Mono Font:** `ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, "Liberation Mono", monospace`

**Character:** native and unbranded, reading as part of the OS in English and Chinese alike. Hierarchy comes from weight (400 / 500 / 600) and from foreground against muted foreground, not size jumps. Tailwind's text scale is overridden in `src/index.css` (`text-xs` 11.5px, `text-sm` 13px, `text-base` 14px, `text-lg` 15px) so shadcn components inherit desktop density.

### Hierarchy
- **Dialog title** (600, 15px / 22px): dialog headings only.
- **Empty-state title** (600, 14px / 22px): the one line of an empty state (Home with no Hosts).
- **Panel title** (600, 13px / 20px): sidebar headers ("Hosts"), panel headers ("Files"), Home's group headings (followed by a `text-xs` muted count with tabular figures).
- **Body** (400, 13px / 20px): the default, set on `body`. Host and file names, tab titles and theme names use 500.
- **Label** (400 or 500, 11.5px / 16px): status bar, tooltips, menu labels, hints, column headers; Host list group rows at 600.
- **Monogram** (600, 11px in lists, 11.5px on Home's cards): up to two initials (`web-01` is `W1`).
- **Address** (mono, 11.5px): `user@host[:port]` under or beside a Host name, and the focused Host's address in the status bar.
- **Terminal** (mono 13px, line height 1.2): the user may change family and size in Settings.

### Named Rules
**The Mono-Means-Exact Rule.** Mono is used only where every character matters: the Terminal, addresses, paths, host key fingerprints and key paths, commands quoted in copy. Never for labels, counts or decoration.

**The Sentence Case Rule.** All UI copy is sentence case. No uppercase labels, no letter-spaced small caps. Theme names are proper nouns, shown untranslated.

## Layout

**Anatomy.** Left to right: the 48px nav rail, then a resizable sidebar column (default 248px, min 200px, max 40%, collapsible), both on `sidebar` with no rule between them; a 6px gutter; the main column on the ground. Top to bottom: the window above a full-width 24px status bar.

**Nav rail.** A 34px drag region clear of the macOS traffic lights, the app mark (the three-star `>_` constellation in primary, 28px), then destinations and views 4px apart: Home, Hosts, Port forwards, Snippets and SFTP. Short viewports tighten those gaps to 2px so Local terminal and Settings stay reachable at the bottom. Rail buttons are 36px with 18px icons and a tooltip to the right.

**Snippets.** The sidebar groups saved commands by their optional group name. A Snippet scoped to Hosts appears when a Terminal on one of those Hosts is focused. Rows have separate Run, Edit and Delete buttons. With a live Terminal, the command palette searches available Snippets by name or group. A Snippet with variables opens a dialog with a field per variable and its default, when present. An explicit Run sends the expanded command through the focused Terminal and the active Broadcast audience, using each shell’s paste mode and the Snippet’s Enter preference. The sidebar header and command palette offer native file pickers to import or export the Snippet library. Import results show the number added and list each skipped duplicate name. The editor's Add step turns the command into a list of steps, each a bordered box with its type, its fields (text and Enter, a key, the text to wait for, a timeout, a question and how it is answered) and Move up / Move down / Remove icon buttons; one text step left turns back into the plain command, and a note says a multi-step Snippet runs only in the Terminal it starts from. Its run shows in the timed-send bar over that Terminal ("name: step 2 of 5", what it waits for, Stop); an Ask step's question, with its answer field, appears in the same bar with Continue. A single-step Snippet's row also has Run on several Hosts, which opens a dialog: a segmented control (Hosts, Group, Tag) over a filtered checkbox list of Hosts with mono addresses, a Group or Tag select (the Hosts it reaches listed below), and the time limit per Host; then the variables and the dangerous-command question as for a Terminal. The results replace it in the same dialog: "2 of 5 done", then "4 of 5 succeeded", and one bordered row per Host with a state dot (muted while waiting, success for exit code 0, destructive otherwise), name, mono address (stand-ins in privacy mode), the state or exit code or failure, a Copy icon button and the output in a muted mono block; Copy all results and Stop (Close once done) in the footer. Connect questions open over it one at a time.

**Chrome rows.** The sidebar header, horizontal tab strip and dock toggles align in a 34px row. The empty space in the row drags the window. In vertical mode the dock toggles stay across the top beside a full-height drag region. On macOS `--chrome-inset` keeps the leftmost chrome clear of the native traffic lights at every zoom level.

**Workspace.** Below the top chrome, the Terminal panel and the File panel (docked right, default 340px, min 240px; or bottom, min 140px; keeping its pixel size as the window resizes) are separated by a 6px gutter, with 6px of ground at the sides and bottom of the main column. Home, Settings and Port forwards are tabs that fill the workspace in a `surface` panel.

Within a tab, the focused pane splits to the right or down. Nested panes share a 1px divider with an 8px drag target. Dividers can also be moved with the arrow keys when focused. The focused pane keeps the primary inset ring, and other panes are dimmed. Broadcast recipients also show a dashed 1px warning-colour border inset by 2px, including the focused pane. The border sits above the Terminal canvas and leaves room for the focus ring. A Terminal in a named Broadcast group shows the group's name in a 1px-bordered `text-xs` tag on `background/85`, 4px from its bottom and 8px from its right edge, muted at rest and in the warning colour while it receives Broadcast. The Terminal menu's Broadcast submenu holds the preset groups (This tab, This window), the pane's own group, Pause or Resume while Broadcast runs, and the Broadcast group radio list (No group, each group) with New group…, which opens a name dialog prefilled "Group n". A Terminal that left Broadcast when it reconnected or restarted shows instead a popover-surface chip with `shadow-overlay` 8px from its top-right corner: a warning radio icon, "Left Broadcast after reconnecting or restarting" and an outline Rejoin Broadcast button.

**Dragging panes.** In a split tab, pointing at a pane shows a 32 by 16px grip at the middle of its top edge (`background/85`, 1px border, 6px radius); panes drag only by it, never from inside the Terminal. Dropping on another pane's edge (the outer quarter on each side, nearest edge wins) puts the pane on that side; its middle swaps the two. A tab dragged from the strip onto a pane of the shown tab lands on the nearest edge and its panes join the tab, up to the pane limit. While dragging, the target half (or the whole pane, for a swap) shows a `primary/15` fill with a 1px `primary` border, 8px radius and `shadow-panel`; nothing shows where a drop is refused.

**Pane numbers.** Holding the pane number shortcuts' modifiers (Ctrl+Cmd on macOS, Alt+Shift elsewhere, the same as focus by direction) for 0.4 s with nothing else pressed puts each pane's number at its centre, counted in layout order (through the split tree, left before right and top before bottom): a 40px `primary` square with an 8px radius and `shadow-overlay`, the digit in 18px semibold `primary-foreground` tabular figures. A digit then focuses that pane, restoring a maximized layout; the same chords work without waiting for the numbers. Letting go of a modifier, any other key (which reaches no Terminal while they show), the window losing focus or input method composition hides them. They show only while the active tab displays more than one pane.

**Gutters are the handles.** The 6px gap is the resize handle itself: a 2px by 28px grip in `border` at rest, `muted-foreground/40` on hover, `ring` while focused or dragging.

**Home.** A centred column (max 72rem, 24px side and 20px top padding) starts with a 36px search field, the Host sort menu, the Cards and List control and the New Host, Local terminal and Import buttons. Recent and each Group use the selected layout, with 20px between sections. The default Cards layout uses an auto-fill grid with a minimum width of 15rem per card and 8px gaps. List uses a single column with 6px gaps. Home remembers the layout across restarts. Home and the Host list share the saved sort order for Hosts within each Group. Recent keeps its most recently opened order.

**Host list selection.** Click a Host or press Space to select it. Cmd or Ctrl toggles a Host and Shift selects a range in the displayed Host order. The sidebar footer shows the selection count and opens actions for the selection. Enter or double-click opens a Terminal on the focused Host.

**Command palette.** A Host row shows its Connection dot (with `tabs.status` text for assistive tech) and, when a Terminal on it is open in the Window, an Open badge (1px border, 4px corners, `text-xs` muted). Choosing it switches to that Terminal; holding Cmd (macOS) or Ctrl while pressing Enter or clicking opens another. A leading `>` lists only actions, a leading `@` only the focused remote Terminal's commands, newest first, as 8px state dots and mono command lines (stand-in addresses in privacy mode, folded ones noted as Folded); choosing one scrolls the Terminal there like the Command outline. Without Command marks `@` says why instead of a list. A muted `text-xs` line under the list names both prefixes and the modifier.

**Quick connect.** A valid SSH address adds an outline action above the Hosts on Home and the first result in the command palette. Both read “Connect to …”; in privacy mode they name the address’s stand-in without the user. An exact saved Host name takes priority in either search.

**Save as Host.** A Temporary Host offers this action in its tab menu and, when focused, at the right of the status bar. The Host editor fills in the connection details and asks for a name. Saving keeps the same Connection, Terminals and File panels.

**Listening ports.** Below the rules, the Port forwards tab has a Listening ports section (panel title, one muted lead line): a bordered list with a row per TCP port the Host listens on, the port in mono with tabular figures, the programs that own it ("Unknown program" muted when the Host's tools cannot tell), the addresses in muted mono below (stand-ins in privacy mode), and an outline Forward button that saves and starts a local rule from the same port on this computer (never started on connect). A port that a rule already forwards shows that rule's Start, or "Forwarded to localhost:5432" while it runs. It is checked every 5 seconds while the tab is shown and the Window visible. A muted status line replaces the list while looking, when the Host is not connected, when it has none of the tools that list ports ("Not available"), or when nothing listens. A port that started listening since the user last left the tab carries a "New" badge after its programs (`text-xs` in `primary`, 1px `primary/40` border, 4px corners); the first look marks nothing. Each row ends with an Ignore `IconButton` (eye-off); ignored ports leave the list, and a muted line under it counts them ("2 ignored ports") with a Show / Hide link that lists them muted, without their forward button, each with Stop ignoring (eye). A database listening on every address of the server gets one `warning` line with a shield icon under its addresses: "PostgreSQL listens on every address of db, so it may be reachable without this forward."

**Status bar.** Left: one segment per connected Host (green dot and name), per reconnecting Host (pulsing amber dot, try count), a Port forwards count (a button that opens the forwards view; on-demand rules waiting with no Connection are counted apart, "1 Port forward · 2 waiting"), transfers with speed, and the update notice. Each segment is 10px padded and closed by a 1px right rule. Right: the focused Host's address in mono, the theme menu and Settings.

**Focus mode.** Cmd+Shift+F (macOS) or Ctrl+Alt+Shift+F, the palette and the View menu hide the nav rail, the sidebar column, the File panel and the status bar in one frame, leaving the tab strip over the workspace. The column and the dock are closed by a display rule that saves no sizes, so leaving restores them exactly, and a panel the user had closed stays closed. Every Terminal resizes at once without a size overlay. The dock toggles' place at the end of the tab row holds a 24px pill on the ground (1px border, 8px corners) with the status bar's two-stroke wait, Broadcast, browse mode and Agent access segments and the update notice, shown only when one of them is present, then a Leave Focus mode `IconButton`. On macOS `--chrome-inset` widens to the full traffic-light width and that space drags the window. Asking for a hidden part (Show Hosts, a path opened in the File panel) leaves Focus mode first.

**Rhythm.** Tailwind's 4px scale with 2px steps in chrome: 2px between Host rows, 4px between tabs and rail buttons, 6px gutters, 8 to 12px inside panels, 24px dialog padding.

**Responsive.** A desktop window, not a page: no breakpoints. Minimum sizes (main 320px, Terminal 200px) and collapse do the adapting.

### Named Rules
**The Shared Row Rule.** Chrome rows across columns share one height (34px), so the window reads as one grid; a new header in the sidebar or main column takes the same row.

## Elevation & Depth

Depth is tonal and border-led in every theme. The sidebar, ground, surface and raised roles step in lightness (in dark themes the sidebar is deepest and raised is lightest); work panels are flush on the ground with a 1px border and no shadow. Shadows exist only for things that float above the window or need to lift off a fill: menus, dialogs, the palette, drag previews, drop hints and segmented-control thumbs. Light themes cast soft shadows tinted from the theme's own foreground; dark themes trade the panel shadow for a 1px `border` ring and keep a deep sidebar-tinted shadow under overlays.

### Shadow Vocabulary
- **Panel** (`shadow-panel`; light `0 1px 2px color-mix(in oklab, var(--ui-foreground) 7%, transparent), 0 2px 8px color-mix(in oklab, var(--ui-foreground) 5%, transparent)`, dark `0 0 0 1px var(--ui-border)`): small lifted pieces on a fill: the segmented thumb, the "drop here" hint.
- **Overlay** (`shadow-overlay`; light `0 12px 32px` foreground 18% plus `0 2px 6px` foreground 8%, dark `0 16px 40px` sidebar 85% plus a `0 0 0 1px` border ring): menus, dialogs, the command palette, the dragged Host chip.

### Named Rules
**The Flush Panel Rule.** Terminal, File, Home and Settings panels never float: 1px border, ground around them, no shadow. Depth comes from the theme's tonal steps.

**The Two Shadows Rule.** There are exactly two shadows, `shadow-panel` and `shadow-overlay`, both derived from the theme. Tailwind's `shadow-xs/sm/md/lg` are not part of the system.

## Shapes

One radius scale from `--radius` (10px): `rounded-sm` 6px for inner items (menu items), `rounded-md` 8px for controls (buttons, icon buttons, inputs, menus, tooltips, monogram tiles, theme miniatures), `rounded-lg` 10px for panels, pill tabs, Host rows, Host cards, rail buttons, theme cards and inline alerts, `rounded-xl` 14px for dialogs. Status dots are full circles (6px in the status bar, 8px on tabs and cards); the gutter grip, the rail's pressed-view bar and the tab's hue underline are full pills. Borders are always 1px; the only thicker line is the 3px focus halo.

## Components

Compact and native-feeling; controls recede until hovered, pressed or focused.

### Buttons
- **Shape:** 8px radius, 500 weight, 16px Lucide icons.
- **Primary:** primary fill, primary-foreground text, 90% on hover. At most one per view, for the action that moves forward (New Host on Home).
- **Outline:** `surface` fill with a 1px border, `accent` on hover; secondary actions (Local terminal, Import on Home).
- **Ghost:** transparent until `accent` on hover.
- **Destructive:** destructive fill with ground-coloured text; only for removing data or overriding a security decision.
- **Sizes:** `sm` 32px in panels and dialogs; default 36px beside Home's search; `xs` 24px.
- **Focus:** `ring` border plus a 3px `ring/50` halo on `:focus-visible`.

### Icon buttons
- **Always `IconButton`** (`src/components/IconButton.tsx`): a 26px ghost button with a 16px icon in muted foreground, foreground on hover, and a required `label` that is both `aria-label` and tooltip (with an optional shortcut hint). A toggle that is on shows the `accent` fill (dock toggles).

### Navigation (nav rail)
- **Rest:** 36px, 10px radius, muted icon; `accent` on hover.
- **Destination current** (Home, SFTP, Local terminal, Settings while their tab is focused): `selected` tile, primary icon.
- **View pressed** (Hosts, Port forwards while that column is shown): icon turns foreground and a 2px primary bar marks the rail's left edge, never the tile, so "this tab is focused" and "this column is shown" never read as one state.

### Terminal completion list

Settings → Terminal enables the completion list, which is off by default. Ctrl+Space opens it in the focused remote Terminal at the end of a Shell integration prompt. The list uses the popover surface and monospaced candidate names. It opens at the cursor, under the cursor's cell, or above it when the space below is too short and there is more above. It keeps clear of the pinned command line, and the fix suggestion hides while it is open. Up and Down change the selection, Enter or a click inserts it, and Esc dismisses it. Tab goes to the shell. When the shortcut is enabled but Shell integration or a verified prompt is unavailable, a short message appears in the same area.

The bundled catalog supplies command names, subcommands and options. A path argument lists a single directory through SFTP on the Terminal's existing Connection, using the shell's reported working directory. Candidates match the typed part of the word in any case, with same-case matches first. Picking one deletes what was typed of the word and types the whole candidate, so the command line holds the candidate's own spelling. The user then reviews and runs the command. See [catalog generation](docs/completion-catalog.md).

### Command marks

With Shell integration, each executed command gets a 3px rounded bar in the Terminal's left padding beside its prompt line and a tick on the left third of the scrollbar's overview ruler. Running is `primary`, success `success`, failure (non-zero exit) `destructive`, and a command whose shell went away without an exit code `muted-foreground`. `themes.test.ts` holds each to 3:1 on the theme's own Terminal background. Pointing at a bar shows a popover-surface tooltip to its right: the command line in mono, then the start time, the duration (or Running) and the exit code. Clicking a bar opens a menu to its right: Copy command, Copy output, Copy command and output, then Run again, which is disabled unless the Terminal shows an empty prompt. The ruler and bars hide while a full-screen program has the alternate screen. Settings → Terminal → Command marks turns both off.

### Command range

While the pointer is over a remote Terminal's command, from its prompt to its last row of output (the cursor's row while it runs), a 2px line in that command's mark colour runs down the left padding beside those rows, behind its mark bar, cut off at the edges of the view. It goes away when the pointer leaves the command or the Terminal. A command taller than 500 rows gets no line, nor does anything while a full-screen program has the alternate screen. Settings → Terminal → Command range turns it off.

Settings → Terminal → Time column (off by default) adds a column left of the Terminal's padding, 8 characters wide plus 8px, in the Terminal's font and size and its foreground at 65%: each row shows when its output arrived, `HH:MM:SS` in local time, or with Since command `+2.3s` / `+1:05` / `+1:02:05` after the start of the command above it (a row no command precedes shows the time of day). Rows continuing a wrapped line, rows with no known time and a full-screen program's rows stay blank. Off, the column takes no room. It is not selectable and never copied.

### Pinned command

While the top row of a remote Terminal shows a command's output and that command's prompt has scrolled out of view, the prompt and command line are pinned over the top rows, copied as plain text in the Terminal's font, foreground and background, with a 1px `border` line and a soft shadow below. They take at most five rows and at most 40% of the Terminal's rows (a longer prompt keeps its first rows), and go away before they would cover the next prompt. Pointing at them tints them `primary/12%`; clicking scrolls back to the command and highlights it as the Command outline does. Nothing is pinned while a full-screen program has the alternate screen. Settings → Terminal → Pin command while scrolling turns it off, and Commands not to pin lists program names (by default pagers, editors, `top`-style monitors, `clear` and `history`) that are never pinned.

### Fix suggestions

When the newest command of a remote Terminal matches a row of the fix table (`command-fixes.ts`), a popover-surface bar with `shadow-overlay` and an 8px radius sits in the Terminal's lower-right corner, 16px from the right edge so it clears the scrollbar: a `primary` lightbulb, what the fix does in muted text, the suggested command or link in mono (truncated, full text in its title), a Use (or Open link) button and a Dismiss button. It shows only while the Terminal has an empty prompt, so typing hides it, and it goes away once taken, dismissed or when the next command starts. Use types the command into the prompt without Enter; Open link opens the page in the browser. Settings → Terminal → Fix suggestions turns it off.

### Command outline

The dock's Commands tab lists the focused remote Terminal's Command marks, newest first, in 28px rows: an 8px state dot in the mark colours (as tokens, on the panel), the command line in mono, truncated, and a failed command's exit code in `destructive`. A 28px filter field on top matches command lines in any case. Clicking a row (or Enter) scrolls the Terminal to that prompt and tints its prompt and command line `primary/22%` with a 2px `primary` edge for about a second; the next or previous command shortcut goes on from there. Pointing at or focusing a row shows a popover-surface preview of the first eight lines of its output, toward the Terminal (left of a right dock, above a bottom dock). Each row's More button (shown on hover or focus) opens the Command mark menu, so its actions work from the keyboard; Run again then hands focus to the Terminal. The list is mounted only while its tab is shown and the dock is open. The palette's Show Command outline opens the dock on this tab. Without Shell integration the tab says that it needs it.

### Back to bottom

A Terminal follows new output while it is pinned to the bottom. Scrolling up unpins it: new output no longer moves the view, and a `popover`-surface pill with `shadow-overlay` appears centred 12px above the Terminal's bottom edge, an arrow-down icon that reads Back to bottom. Once output arrives below the view, the pill adds the text New output. Clicking it scrolls to the bottom, pins the Terminal again and keeps focus in the Terminal. Scrolling back down to the bottom, typing or pasting pins it too. Command jumps, the Command outline, the pinned command line, folding and find move the view but never pin or unpin it: after a jump up from the bottom the output stays off the view until the user is back at the bottom, and a jump onto the bottom of an unpinned Terminal leaves it unpinned. When a program finishes redrawing the screen in one synchronized output block, a pinned Terminal shows the bottom again, so the view never stays where the redraw left it. The pill is hidden while a full-screen program has the alternate screen.

### Screen select

Cmd+Shift+Space (macOS) or Ctrl+Shift+Space labels the text worth copying in a Terminal's visible rows: URLs, paths, IP addresses, hashes and UUIDs by default, numbers and one user pattern on request (Settings → Terminal). Each match gets a faint `primary/18%` wash, and a label of one or two lower-case letters sits over its first cells in bold Terminal-font text, `primary-foreground` on `primary` with a 3px radius; the same text shares one label and the matches nearest the bottom get the single letters. Typed letters of a label dim to 55%, and labels that no longer match hide. A popover-surface bar with `shadow-overlay`, centred 12px above the bottom edge (in place of Back to bottom), says to type a label to copy it, with Shift to paste it too, and that Esc cancels. Choosing copies the text (a Copied toast) and leaves it selected; nothing on the screen shows a status toast instead.

### Browse mode

Cmd+Shift+M (macOS) or Ctrl+Shift+M holds a Terminal's view still while its output keeps arriving, to read, select and copy by keyboard; nothing typed reaches the shell. A cursor of its own, one cell ringed 2px in `primary` over a `primary/24%` wash, starts on the shell's cursor (or the last visible row) and moves with a fixed set of keys: arrows or H J K L, Page Up/Down, Home/End, G / Shift+G; V starts a selection there, Y or Enter copies it (or the cursor's row), / opens find and N / Shift+N repeat it, Esc or Q leaves. The view scrolls only to keep the cursor on it. A popover-surface bar with `shadow-overlay`, centred 12px above the bottom edge (in place of Back to bottom), names the main keys, and the status bar shows a Browse mode segment (a `primary` scroll icon) that leaves it when clicked. Leaving shows the newest output. Paste, Paste selection and Ping are disabled in the Terminal menu meanwhile; anything else that would type (a paste shortcut, a dropped path, a Snippet, Run again, a fix) shows a status toast saying browse mode is on. It starts only on the normal screen.

### Timed send

The Terminal menu's Send lines on a timer… (and the palette) opens a dialog: the text in a mono textarea (prefilled with the selection) with its line count, the interval in milliseconds, and the Window's Terminals that take input as checkboxes, the one it came from (and its Broadcast audience) ticked. When the text holds a command that deletes, formats or powers off, Send turns the dialog into a question listing each one by line, the matched part marked in `destructive/15%`, with Back (focused, outline) beside a destructive Send anyway. While it runs, each target Terminal shows a popover-surface bar with `shadow-overlay` 8px from its top-left corner: a `primary` timer icon, "Sent 3 of 10 lines" in tabular figures and a Stop button. A Terminal that closes, loses its Connection or enters Browse mode drops out; if none is left, an error toast says how far it got.

### Snippet bar

Hidden by default. The Snippets sidebar header's Snippet bar toggle (on shows the `accent` fill), the Terminal menu's Snippet bar checkbox or the palette show it below every Terminal of the Window; whether it shows and which Snippets it holds, in order, are saved with the Window's layout. It is a 34px chrome row on `surface` with a 1px `border` top rule, outside the screen: the Terminal loses whole rows to it at once, before the browser paints, and shows no size overlay for it. Each Snippet for the Terminal's Host is a 24px button like a Tag filter (`muted` fill, a border, 6px corners, `text-xs` 500, at most 176px, truncated, the name in its title); the row scrolls sideways, and it says how to fill it when nothing on it is for this Host. A click runs the Snippet exactly as the sidebar's Run does (variables, dangerous-command question, Broadcast, browse mode refusal) and keeps focus in the Terminal. A button's right-click menu offers Move left, Move right and Remove from bar. A trailing `IconButton` opens a menu above it with a checkbox per Snippet for this Host (it stays open to tick several) and Hide Snippet bar. Buttons are disabled while the Terminal takes no input.

### Size overlay

While a shown Terminal changes size (a window or split resize, a font change or zoom) its new columns and rows, `120 × 40` in tabular figures, sit centred over it in a `popover`-surface box with `shadow-overlay`, and leave 1 s after the last change. A Terminal first measured or shown again shows none. Settings → Terminal → Show size while resizing turns it off.

### Pointer while typing

Typing in a Terminal hides the mouse pointer over it until the mouse moves; a modifier alone or a Cmd chord does not. Settings → Terminal → Hide pointer while typing turns it off. A trackpad pinch over a Terminal zooms its font like Ctrl/Cmd+wheel, one size per about 10 % of pinch rather than one per event.

### Local echo

At a remote bash or zsh prompt (Shell integration), a character typed before the Host echoes it is drawn in its cell after the cursor (`.terminal-local-echo`): an opaque cell in the Terminal background, the character in the theme foreground at 50% opacity, in the Terminal font. A deleted character becomes a blank cell. A cursor in the Terminal's own cursor style and colour follows the last one. When the echo arrives the cell goes and the Host's own character, with its colours, shows; when the echo differs it simply goes, with no message. Settings → Terminal → Local echo: Off (the default), Auto (only while echo latency is 50 ms or more) or On.

### Find in Terminal

The find bar floats at the Terminal's top right on the popover surface: the mono query field, Match case, Match whole word and Use regular expression as `IconButton` toggles (on shows the `accent` fill), the match count, then Previous, Next and Close. The toggles are remembered in Terminal settings (also on Settings → Terminal). A regular expression that does not compile shows "Invalid regular expression" in `destructive` in place of the count and searches nothing. Opening find with a one-line selection fills the field with it. Every match ticks the centre of the scrollbar's overview ruler, beside the Command marks on its left.

Selecting a single word faintly washes its other whole-word copies on the screen in Terminal foreground at 16%, until the selection changes; nothing is marked while find shows matches.

### Tabs
- **Style:** pill tabs on the ground, 28px tall, 112 to 208px wide, 10px radius, 4px apart. A Host tab leads with its 20px Host tile and a Connection dot at the corner, named in the label and tooltip. Other tabs lead with a 14px kind icon at 70% opacity. The truncated title and 20px close button follow.
- **Inactive:** muted foreground, transparent border, `accent/60` on hover, close button hidden until hover.
- **Rename.** F2 (outside a Terminal, from the tab with focus or else the active one) and the tab menu's Rename tab turn the title into a 24px field on `background` with the text selected; the status glyph and close button step aside. Enter or leaving the field saves, Esc keeps the title; an empty title returns to the automatic name. Icon-only tabs open the field 192px wide over the stage.
- **Active:** `surface` fill, 1px border, foreground text.
- **Status.** One glyph follows the title (in the icon-only column, at the tab's top right corner), chosen across the tab's splits in this order: needs input (a 12px pulsing `primary` question bubble while a sign-in question waits), failed (a `destructive` cross for a non-zero exit code), running (a `primary` spinner, or a ring filled to the percentage when the program reports `OSC 9;4` progress), progress (the same ring alone: `primary`, `destructive` for an error, `muted-foreground` when paused; a spinner when indeterminate), succeeded (a `success` check), new output (a 6px primary dot, set only while the tab is in the background). Progress goes away five seconds after its last update. About two seconds after the tab is focused, finished, running and new-output states clear and only needs input and progress stay while it remains focused. The tooltip and accessible label name the status, and a folded Host group shows its tabs' strongest one.
- **Terminal menu.** Right-click a Terminal pane to open its menu. The Context Menu key or Shift+F10 opens it from the keyboard. Actions apply to that pane, and the Snippets submenu shows commands available for its Host. Settings → Terminal → Right-click action chooses Open menu, Paste, Copy or paste (copy a selection, else paste) or Nothing; the keyboard always opens the menu, and a link's right-click always shows its link actions. While a program reports the mouse it gets the right-click; Shift+right-click does the chosen action.
- **Paste confirmation.** The text is an editable monospace field on `muted`; edits are checked again, so invisible characters appear in a marked preview below it and lines that delete, format or power off are listed with the match on `destructive/15`. Several lines offer Join into one line and Send line by line (each line with Enter, at the timed send's saved interval, to the Terminal and its Broadcast audience) beside Cancel and Paste; Paste stays the default button.
- **Files dropped on a remote Terminal.** A primary inset ring marks the pane while files hover over it. Dropping asks whether to Upload them (into the Terminal's folder) or Type paths (their local paths, quoted, at the cursor), with a Remember my choice checkbox; Settings → Terminal → Files dropped on a remote Terminal changes a remembered choice back to Ask.
- **Terminal log.** A tab shows a log indicator while any of its Terminals is writing a log. Use the tab menu, Terminal context menu, or command palette to start or stop. Settings → Terminal controls the output folder and automatic logging.
- **Recording.** A separate circle indicator appears while any Terminal in the tab is recording. The tab's tooltip and accessible label name each active indicator. The Terminal context menu, tab menu, and command palette offer independent Recording controls. Recordings use the same output folder as Terminal logs.
- **Durable Terminal.** A 12px infinity mark follows the title of a tab showing a Durable Terminal: `success` while attached, `warning` while detached (its Connection is away and the shell runs on), `muted-foreground` once its shell ended. The tooltip and accessible label name the state. Closing such a tab (or a pane, or other tabs that hold one) always asks, even with close confirmations off: Keep running (the default button) detaches, End stops the shell, Cancel keeps the tab; the dialog also counts other busy Terminals the close ends. Closing a Window or quitting keeps Durable Terminals running without asking.
- **Durable Terminals and app files on a Host.** A Host with Durable Terminal on has Durable Terminals… in its menu: a list of the shells running there (start time, Attached or Detached, process id) with Attach (opens a tab, or shows the one that has it; attaching takes it over from a tab elsewhere) and End (`destructive`), plus Refresh. Every saved Host's menu has Clear app files on this Host…, which first shows `~/.sshastra` in mono, its files with sizes and how many Durable Terminals would end; Clear is `destructive` and disabled when there is nothing.
- **Terminal bell.** The default is None. Flash tab briefly shows a 2px inset primary ring around the ringing tab, fading once. With reduced motion, the ring stays still before clearing. Sound plays a short tone.
- **Tab colour.** A 2px pill underline runs along a Host tab's bottom edge in its automatic ANSI hue at full strength when active and 40% when inactive. The tab's context menu offers six colours and an automatic setting. A custom colour replaces the underline and uses the matching `--ansi-*-ink` token at full strength for contrast in every theme.
- **Locked tabs.** A 14px lock in muted foreground takes the close button's place and appears in the tab's accessible label. Locking applies to the whole tab. Panes in a locked split can close while another pane remains open. A Terminal that ends in a locked tab stays open whatever the exit behavior setting says.
- **Restored panes.** A remote pane restored in Restore layout mode centres its disconnected status and an outlined Connect button on the workspace surface. In Restore and connect mode, each pane waiting its turn shows a muted waiting status.
- **Vertical tabs.** Settings → Appearance can place the same 28px tabs in a scrollable column between the sidebar and workspace. Drag its 6px gutter or use the gutter's arrow keys to resize it. The width defaults to 192px and can grow to 320px when space allows. The strip controls can narrow it to a 38px column of icons. The title and status remain in the tooltip and accessible label. The app remembers the width and icon-only preference.
- **Host grouping.** In vertical mode, tabs that belong to the same Host can sit under its collapsible header. A single tab stays at the top level. The group takes the position of its first tab. Collapsing a group keeps its workspace mounted and shows its Connection state, tab status, and bell activity on the header.
- **tmux view.** Each tmux window of a tmux view is a tab, named by tmux (the window name), and each tmux pane is a pane laid out in tmux's proportions, with no cap on panes per tab. The tabs sit together right after the Terminal tmux runs in, inside a 1px dashed `border` frame (10px radius, 1px padding, 4px gaps) led by a muted mono `text-xs` "tmux" label (left out in the icon-only column); the label of each tab adds "tmux window". Closing, renaming, splitting, divider drags, pane grips and keyboard resizes look as in any tab but are asked of tmux, so a change shows once tmux reports it (a refusal is an error toast). tmux's current window and active pane get focus when tmux changes them, and tmux's current window is shown only while the user looks at that tmux view. Each pane is a Terminal screen of the size tmux gives it; tmux's client is sized to the tab, so the panes fill it. A pane first shows what tmux holds for it (its screen and history, quietly: no bell or notification from it). When the Connection drops the tabs fold back into the Terminal; once the new shell is in the same tmux session again they return where they were, with their colour, lock and focused pane.
- **Tab navigation.** Left and Right move across horizontal tabs. Up and Down move between visible vertical tabs. Home and End go to the first and last visible tabs. Delete and middle-click close unlocked tabs. Dragging reorders with a 2px `ring` insertion bar. Releasing a dragged Terminal tab outside the Window moves it: onto another Window it becomes that Window's last tab; on the desktop it opens in a new Window of the same size under the pointer, as though the old Window had been dragged by the tab. A tab that cannot go (Home, other pages, a tmux view, a Window's only tab on the desktop) stays and a status toast says why. New Terminal and split controls stay in the tab strip, and the File panel dock toggles stay at the top right.

### Host list rows
- **Style:** 30px, 10px radius, 2px apart: a 20px monogram tile, the name at 500 (max 65% of the row) with an inline Connection dot, then the address in mono `text-xs` muted, truncated. A row menu button appears on hover. Group rows: chevron, primary folder icon, name in `text-xs` 600; children indent 12px.
- **States:** `accent` on hover, `selected` when selected; search matches are bolded in foreground.
- **Sorting:** The header's sort menu offers manual order, name, address and last connected. Only manual order supports drag and drop, and search results keep dragging disabled.

### Inherited values

In the Host editor and the Group defaults dialog, a field a Group fills in shows the Group's value as its placeholder and a muted `text-xs` line under it, "From Group “Name”: value". Once the field holds its own value, the line says it replaces the Group's, with a link-style "Use Group value" button that clears the field.

### Tag filters

The Host list and Home put a horizontally scrolling strip of Tag buttons below search when saved Hosts have Tags. The 24px buttons use the `muted` fill, a border, 6px corners and `text-xs`. The active button uses `selected` fill and exposes its pressed state to assistive technologies. All Tags clears the filter. A selected Tag narrows the results alongside the search, opens matching Groups in the Host list and leaves dragging disabled. Home shows Recent again when the filter and search are cleared.

Plain searches in the Host list, Home and the command palette match Tags. A query such as `tag:East Coast` matches the full Tag name regardless of case, including spaces. In the Host list and Home, commas separate terms that must all match (`web, tag:East`), and a plain term also finds a phrase in a Host's notes.

A Group's menu starts with Open all (the count of its Hosts, nested Groups included; disabled when empty). More than five ask first, like Connect all for a selection, and connect one at a time.

A Host's notes are a 3-row textarea at the end of the editor's basic fields. Home shows them as the card's tooltip and, in List, a muted `text-xs` line under the address; Host rows add them to the tooltip. Privacy mode shows notes nowhere but the editor.

### Host cards and rows (Home)

- In Cards, each card is 56px high with a 10px radius, 1px border, `ground` fill and 12px horizontal padding. The 32px Host tile shows the Connection dot at its corner with a 2px ground ring. The name at weight 500 sits above the mono address. The menu button appears on hover or focus.
- In List, each row uses the same border and fill, a 48px minimum height and a 2px accent in the Host's theme hue at the left edge. A 20px Host tile leads. The name and mono address sit together, with Tag chips that wrap when room runs out. The Connection status is written out beside the menu.
- Both layouts use `accent` on hover, `accent/70` when pressed and a 3px focus halo. Tab reaches the Host action and its menu in both layouts. Enter or Space on the focused Host opens a Terminal.

### Host tile

The Host editor offers platform and generic icons and an Automatic choice. Its Host colour picker offers the six ANSI hues with tile previews. Choosing Automatic restores the hue derived from the Host's id. The tile uses the chosen icon, then a detected icon if available, then the Host's initials. All glyphs use `--ansi-*-ink` on the Host's hue at 15%. Tiles are 20px in lists, menus and tabs and 32px on Home cards.

### Status bar
24px on the ground with a 1px top rule, `text-xs` muted foreground, segments closed by 1px rules; clickable segments take `accent` on hover and an inset focus ring. Every segment is live state, never a placeholder ("No Connections" when there are none).

While Broadcast is active, the first segment shows a warning-colour radio icon and the current group (This tab, a tab's title, This window or a named group). Clicking it turns Broadcast off; the icon-only segment after it pauses Broadcast. While paused, it shows a warning-colour pause icon and "Broadcast paused · <group>" instead, or "Broadcast paused · Password prompt" when a recipient asks for a password (a status toast says so once); clicking it resumes Broadcast.

While a Terminal (local or remote) is focused, a segment before the address shows its columns × rows in tabular figures, following the window, splits and font size as they change; other panes show none.

When enabled in Terminal settings, the latency segment beside the focused remote Terminal's address shows its most recent SSH keepalive round-trip time in tabular milliseconds. It reads “Latency unavailable” before the first sample or when the Connection cannot provide one.

The privacy toggle sits beside the theme menu. Its pressed state uses the `selected` surface and an eye-off icon. While active, every address the app shows (Host cards and rows, tabs, the status bar, the palette, prompts, Port forwards, error messages, toasts and notifications) appears as its stand-in: an address of the same family from the documentation ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32, names under example.com), the same one for the same address throughout the run. User names in `user@address` are left out. Terminal screens, editor fields and anything copied or saved keep the real text. Address search remains available and the Port forward count stays visible.

When Agent access is enabled, a status bar segment shows its name and a cable icon. Click it to turn access off for all Hosts. The tab strip shows the same icon and names the shared state in the tab label whenever an open Terminal in that tab is exposed. A collapsed Host group carries the icon for its shared tabs.

A command proposal opens a modal in the Window that owns the selected Terminal. It names the saved Host and Terminal ID, renders the complete command as selectable monospaced text with whitespace preserved, and offers Reject and Copy command. The clipboard action leaves submission to the user. Background alerts omit proposal text.

Settings → Agent access lists recent tool calls newest first. Each row shows the MCP tool, result, local time, and any permitted Host or path. Load older activity retrieves earlier calls. Refresh and Clear activity are available while Agent access is off. A write that replaced a file has Restore…, which asks first: the path in a muted mono box, Cancel (focused) and a destructive Restore that puts back the copy saved on the Host before the write. Restoring needs the Host connected; failures stay in the dialog in `destructive`.

### Toasts

The lower-right corner of the workspace stacks up to three in-app toasts above the status bar. Cards use the raised surface, a 1px border, 10px radius and a status icon. They report completed or failed transfers when both transfer lists are out of view, Port forward failures, Remote edit upload failures, import results and explicit copy actions. Terminal copy on select is silent.

Additional toasts queue in arrival order. A normal toast stays on screen for five seconds. An error stays until dismissed with its labeled close button. Persistent live regions announce normal messages politely and errors assertively without moving focus.

### System notifications

The desktop app posts system notifications while its window is in the background. Each upload, download, or copy request produces one summary after all its transfers finish, including failed and cancelled items. A lost Connection can report one failed reconnection across the Terminals sharing it. Program requests show under a localized Terminal notification title, with up to one notification per Terminal per second. Existing in-app toasts follow their own visibility rules.

Settings → Notifications has independent controls for transfer batches, failed reconnections, long-running commands, and Terminal programs. The long-command threshold accepts whole seconds and defaults to 10. The category explains the Shell integration requirement and how to enable it when it is off. When an integrated remote shell reports the end of a command that exceeded the threshold, the notification shows the Host name, exit code, and a command preview if the shell supplied one. A Terminal tab's menu adds **Notify when a command finishes** and **Notify on new output**, saved with the layout. The tab's choice wins over the global long-command setting: every command that ends notifies, whatever its duration, and so does a hidden tab while its Window has focus. New output notifies once, then waits until the tab has been shown in a focused Window again. Nothing notifies while the Window has focus and the tab is shown. A click on a Terminal's notification brings back its Window and shows that tab; other notifications restore the active window when the desktop reports activation. See the [platform checks](docs/notifications.md) for permissions and activation behavior.

### Settings navigation

The top search field filters settings across all categories. Results keep their category headings and the original controls. Search matches titles, descriptions, and keywords in English, Simplified Chinese, and Traditional Chinese. Clearing the field returns to the selected category. Choosing a category clears the search and scrolls its rows to the top.

The left navigation lists Appearance, Terminal, Triggers, Files, Connection, Transfers, Shortcuts, Backup & sync, SSH keys, Known hosts, Notifications, Updates, Agent access, and Diagnostics in that order when available. Appearance includes workspace layout and interface language. Language can follow the system or be set to English, Simplified Chinese, or Traditional Chinese. The categories from Backup & sync on use the installed app's native features. The current category uses the `selected` surface, and narrow workspaces place the categories in a horizontally scrolling row above the controls.

Settings → SSH keys lists the private keys in `~/.ssh`: the file name in mono, then a muted `text-xs` line with the type (or "Type unknown"), whether it has a passphrase, and the comment, then the fingerprint in mono. Copy public key sits at the right of each row; a key whose public half is unknown says so in its place. Refresh, Show in file manager and the primary New key… are in the section's row. Privacy mode hides the folder path, comments, fingerprints, and the reveal and copy actions.

**New SSH key.** The dialog (also the palette action New SSH key…) fills in a free name (`id_ed25519`, then `id_ed25519_2`), Ed25519 and `user@computer`. RSA 4096 is the other choice, for old servers. The passphrase is behind a checkbox; while it is off, a muted line says that anyone who can read the file can use the key. Problems show under their field once the user tried to create the key. The passphrase fields empty as soon as they are sent.

Settings → Known hosts reads the user file used to check new Connections and lists the host field, key type, fingerprint, marker, and file line number. Hashes appear as stored. Open the parent folder through the file manager or copy an OpenSSH removal command for a concrete endpoint. The command targets the listed file and removes all matching ordinary key lines, including the aliases on those lines. Privacy mode hides the path, host fields, fingerprints, and reveal and copy actions.

Settings → Connection accepts a custom Unix agent socket or Windows named pipe in a text field. The field saves on Enter or blur. Clearing it returns new Connections to the system agent. A Connection uses the same source for authentication and agent forwarding when its Host enables forwarding.

Appearance applies interface zoom immediately and remembers the selected percentage from 90% to 125%. The interface font takes a single local font family name and falls back to the system UI stack when that family is unavailable or the field is blank. The Terminal category has its own font family and size controls.

In Shortcuts, each action lists its current key combinations. Select a combination to record its replacement, or press Esc to cancel. When a combination is in use, the row names the conflicting action and lets you replace it, leaving that action unassigned. Restore one action or reset the whole category to the platform defaults. On Windows and Linux, the recorder explains that Ctrl with a letter is reserved for the Terminal shell. A window-wide action can take a two-stroke shortcut: after the first combination the button reads "⌘J … Press a second key, or Esc to keep it alone.", and a key within 2 s (modifiers optional, never Esc) becomes the second stroke, shown as `⌘J T`; a combination that is another action's whole shortcut or its first stroke is a conflict like any other.

**Two-stroke shortcuts.** After a two-stroke shortcut's first stroke the window waits 2 s for the second key, and the status bar leads with a segment (in Focus mode, the tab row's pill) holding a `primary` keyboard icon and the first stroke followed by "…", in `foreground`. Nothing typed meanwhile reaches a Terminal: the second key runs the shortcut, Esc or any other key only ends the wait; input method composition, the window losing focus or the timeout end it too, and the next key goes where it would have. A second key pressed with the first stroke's modifiers still held counts as pressed alone. Resizing panes is repeatable: for 1 s after it each further arrow (or a held one) resizes again without the first stroke, and any other key ends that and reaches the Terminal. On Windows and Linux resizing panes defaults to Ctrl+Shift+S then an arrow, since every single chord on the arrows is taken by the shell or the system. Window, Terminal and File panel shortcuts and their displayed hints update as soon as the setting changes.

Terminal keyword highlighting uses the active Terminal palette. Settings → Terminal offers a switch for the built-in rules and a list of custom text or regular-expression rules. Matches use xterm decorations in the visible normal buffer.

Settings → Triggers lists each Trigger as a bordered row (on/off checkbox, name, then pattern in mono and its action, scope and cooldown in muted `text-xs`, edit and remove icon buttons); adding or editing opens a dialog. A highlight Trigger paints its match like a manual highlight (the palette hue behind, AA ink over it). A hint is a one-row pill at the right edge of the matched line's last row, at most 40 cells and half the Terminal's width: the Terminal's font and foreground on `primary` 14% over the Terminal background, a `primary/45%` 1px border, 3px radius, ellipsis, and it never takes the pointer. Both go away when the column count changes. A send Trigger's editor shows the text in mono, an Enter checkbox and a muted note that the text is stored in plain text. Its first send on a Host asks in a dialog: the text in a mono `bg-surface` block, whether Enter follows, and "Don't send" (focused, outline) beside "Allow and send".

### Theme gallery (signature)
Settings lists every theme as a card (10px radius, 6px padding, auto-fill at min 10rem, 12px gaps), light and dark in their own groups. Each card is a miniature of the window drawn from that theme's own values (tab strip, sidebar, a few lines of Terminal text, the six ANSI swatches and a primary square) with the name in `text-xs` 500. Checked: primary border, `selected` fill, primary check. Hovering or focusing a card previews that theme across the whole window, Terminals included; leaving restores the committed one; click commits. The status bar's theme menu lists the same themes.

### Inputs / Fields
- **Style:** 1px `input` stroke, 8px radius, 36px default (Home's search is 36px on `ground`), placeholder in muted foreground.
- **Focus:** border turns `ring` with a 3px `ring/50` halo.
- **Error:** border turns `destructive` with a `destructive/20` halo; message below in `text-xs` red.

### Resource panel

The dock beside a remote Terminal has Files, Resources and Commands tabs in both dock positions. Each pane starts on Files and remembers its own selection in the current Window. The active pane supplies the dock content. Selecting Resources reads the Host over the Terminal's existing Connection while the dock, tab, and Window are visible. The Resources tab can set the shared sampling interval to one, two, or five seconds. It defaults to two seconds, and a change applies to visible panels immediately.

The panel groups CPU usage and core count, 1-, 5-, and 15-minute load, memory, swap, uptime, up to five disk mount points, and receive and send rates for each non-loopback network interface. Rates appear after the second snapshot. The panel shows five-minute trends for CPU, one-minute load, memory, swap, and aggregate disk and network activity. Hiding the panel clears the current snapshot and stops sampling. Recent trends remain in the Window's memory between visibility changes and clear when the Terminal moves, closes, or loses its Connection. Linux, macOS and FreeBSD Hosts are read; on macOS CPU usage shows from the first snapshot. The panel shows a status message while connecting or measuring and when the Host runs another system (or a Linux without the required `/proc` files). When sampling fails, the panel says it is retrying (attempt 2 of 5) and tries again after 2, 4, 8, 16 and 32 seconds; a snapshot starts the count over. After the fifth failed retry it stops and shows a small outline Retry button. A reconnected Connection starts sampling afresh. An unsupported system is never retried.

Below the readings, optional sections open and close with a full-width disclosure row (chevron, `text-xs` semibold title, `aria-expanded`); only an open section is sampled, and which are open is remembered with the interval. **Processes** lists every process the Host reports in a compact `text-xs` table: PID, user, CPU % (one core is 100 %; "–" until the second sample), resident memory and the command line in mono (through privacy mode), truncated with the whole line as its tooltip. A 28px search field above matches command, user or process id in any case. Column headers sort (CPU and memory descending first, the others ascending; a second click flips; `aria-sort`), the busiest first by default, and at most 100 rows are drawn with a muted count below ("Showing 100 of 412 processes"). Each row's lightning icon button (shown on hover or focus) asks before anything is sent: a dialog with the process id, its user and command in a muted mono box, a Signal select (TERM by default; INT, HUP, STOP, CONT, KILL, each with its meaning), Cancel (focused) and a destructive Send TERM. A refusal stays in the dialog in `destructive`: another user's process says only its owner or root can signal it; an ended one says so. Without `ps` the section says it cannot list processes.

**Containers** (only on a Host with the `docker` command) lists every container in a compact `text-xs` table: name and image in mono, then Docker's status with a 6px state dot (`success` running; `warning` paused, restarting or removing; `destructive` dead; muted otherwise) and the published ports below it in muted mono; names, images, status and ports go through privacy mode, with a muted count below. When the daemon refuses the user the section says to join the docker group; when it is not running it says so; neither is an error. **GPUs** (only with `nvidia-smi`) lists each NVIDIA GPU as "GPU 0 · name" over three readings (use, memory used / total, temperature); what the card does not report is "–". An `nvidia-smi` that fails (no driver, no GPU) or lists no GPU hides the section, as on a Host without it.

### File panel path bar

- Back, Forward and Up sit beside a compact `muted` field. Each monospaced breadcrumb opens that directory. Long paths scroll horizontally and show the current directory at the right.
- Click the blank space or edit icon to select the path for editing. Enter opens an absolute path, `~` or `~/x`; `$NAME` and `${NAME}` take the variable's value on the Host, and an unset one is named below the path bar with the field kept open. Escape or leaving the field restores the breadcrumbs. Navigation errors appear below the path bar.
- Recent directories (a history icon, beside Bookmarks) lists the saved Host's recent directories, newest first, in monospace; it is absent in privacy mode.
- New file opens a name dialog and creates an empty file in the current directory. Show conflicts in the dialog.
- Find by name opens an inline search below the remote path bar. Match a substring or a wildcard pattern with `*` and `?`. Show each result's parent path and report when only part of the tree could be searched. Selecting a result returns to the file list with the entry selected and in view.
- Alt+Left and Alt+Right browse history when focus is in the File panel outside text fields. Each panel keeps its own history in memory. Opening a different directory from a previous point in history replaces the forward entries.
- Settings → Files lets a Terminal follow navigation in its paired File panel. It is off by default. A successful navigation changes the Terminal's directory only at a confirmed empty prompt. The setting explains the Shell integration requirement and how to enable it.
- Settings → Files shows which local application opens a Remote edit. System default is selected initially. The native picker selects an application, and the row shows its path and a control to return to system default. If the chosen application fails to open the file, a successful system-default fallback shows a toast.

### File panel list

- The list always includes Name and Size. Settings → Files remembers whether to show Modified (on by default) and Permissions (off by default). Click a column heading to sort within the directory and file groups. The active heading shows the sort direction. If the sorted column is hidden, the list uses ascending name order until that column returns or another sort is chosen.
- Right-align sizes, show modification time in the current locale, and show Unix permissions in monospace. Keep column headings above the scrolling rows and let narrow panels scroll sideways to reveal the enabled columns.
- Use a folder icon in ANSI blue, link icons in cyan, archives in yellow, images in magenta, code in green, and audio and video in red. Documents and other files use muted foreground. Draw coloured icons with the theme's `--ansi-*-ink` tokens. Classify regular files by their extension and use the folder or link shape for those entry kinds.
- F2 and the row menu’s Rename action edit the name within the row. Enter saves, and Escape cancels. Show validation and rename errors below the list and keep the name editable.
- In the remote row menu, Compress takes the selection and opens a name dialog for a new archive in the current folder, with a `.tar.gz` / `.zip` radio row of outline buttons under the name. Extract appears for a single supported archive (tar, tar.gz / .bz2 / .xz / .zst and their short forms, zip, or one `.gz` / `.bz2` / `.xz` / `.zst` file) and confirms the new sibling folder (or file). Once the Host's tools are known, an entry or format whose program is missing stays visible but disabled, with a muted "Needs xz on the server" beside it. Keep conflicts, missing tools and other operation errors in the dialog.
- Typing on the focused list filters it by name: the filter field appears above the list with the typed text, focus stays on the list, Backspace edits and Esc clears; the SFTP tab keeps the field shown. F5 refreshes.
- The footer shows item and selected counts after filtering. Selected entries outside the filter stay selected and are counted as such; operations still act on them. When selected entries are hidden files, show their count alongside the visible selection.
- **Preview** (a toolbar toggle beside Find by name; ⌘Y on macOS, Alt+P elsewhere, from anywhere in the panel outside text fields) shows the one selected file without downloading it: below the list in a narrow panel, beside it (1px `border` divider) once the panel is 36rem wide. Its name sits on top in muted monospace. Images draw scaled to fit; Markdown renders as formatted text in the UI font (raw HTML and images dropped, web links opened in the browser); a PDF shows one page at a time at the panel's width, with Previous / Next icon buttons around a "Page 2 of 9" line, and a muted line when it cannot be drawn; other files show as monospaced text unless a NUL byte in the first 8 KiB marks them binary, which a muted line says instead. Files over the Remote edit limit (10 MiB) are not read and say so. With no single file selected it asks for one; a read error shows in `destructive`. The toggle is per panel and kept while browsing.
- **Properties…** (remote row menu, before New file) opens a dialog with a two-column `dl` (muted `text-xs` terms): folder (mono), kind, size (`formatSize` and the exact byte count; a folder's behind an outline `xs` Calculate button, spinner and Cancel while it runs), modified, permissions (mono `rwx` and octal), owner and group as `name (id)` (the bare id, or Unknown, when the Host cannot name them), free space as “1.2 GiB free of 20 GiB” (Unknown without it), and for a file SHA-256 behind Calculate, then the mono hash with a Copy icon button; failures show in `destructive` beside Calculate. Close in the footer.
- **Compare** (row menu, File panel and both SFTP tab columns): Compare selected files with two files selected, or Select for compare on one file and then Compare with “name” on another (any folder, panel, Host or this computer). It opens a wide dialog (up to 72rem, 48rem tall), the one read-only view that is a dialog because its two reads cannot be kept as a tab: the title with a Swap sides icon button, each file as `−` (`destructive`) or `+` (`success`) with its place in 500 and its path in muted mono, a muted `text-xs` summary ("3 added · 1 removed") with notes for differing line breaks, a missing final line break or a comparison shown in whole blocks, then the lines unified in mono `text-xs` on `surface` with a 1px border: both line numbers in muted, the sign, the text (controls shown as symbols), removed rows on `destructive/10`, added rows on `success/10`, 20px rows virtualized. Unchanged runs keep three lines beside each change and fold into a full-width muted "Show 12 unchanged lines" button. A file over 10 MiB or not text is refused by name in `destructive`, as is a read error; identical files say so.
- **Drag out.** One remote file dragged out of the Window on macOS or Windows is copied where it is dropped. Anything else released outside the Window (folders, several entries, any drag on Linux) is downloaded as ordinary transfers, and a drag-out row appears under the File panel (and the SFTP tab) above the transfers: a 36px `muted` row with 6px corners, a spinner and "Getting 3 items ready to drag…" while downloading, then a grip icon and "Drag 3 items to the desktop or a folder" with a grab cursor. Pressing it and moving 4px starts the system drag of the local copies (copy only); a drop shows a status toast. A failed download turns the row's icon `destructive` and points to Transfers. The row stays until its Discard `IconButton`, so the copy can be dropped more than once; Discard cancels what still downloads and deletes the copy.
- **Compare folders** (SFTP tab, an icon button in the remote column's header, enabled while both columns are open) compares the local folder shown with the remote folder shown in a dialog the size of Compare: both paths (remote through privacy mode), a progress line with Cancel while it walks, then filter pills with counts (Only on this computer, Only on <Host>, Different, Same; Same is off at first) and a muted note of entries the transfer exclude patterns left out, over a 24px virtualized table: difference (one-side in `primary`, different in `warning`, same muted), relative path in mono, then each side's `formatSize` and time (or Folder). Each row starts with a checkbox (disabled, with a tooltip, for Same and file-against-folder rows) and the header one checks every row shown. Below the table: a direction radio group of outline buttons (Upload to <Host>, Download to this computer, Both ways, newer wins), a "Delete what is only on <destination>" checkbox, off at first and disabled both ways, a muted status ("2 transfers queued · 1 deleted · 1 left as it is", deletions that failed in `destructive` with the paths in the tooltip) and the primary Sync N entries button (counting what will be copied or deleted). With deletes it first asks in a small dialog: "Delete 3 entries on <Host>?", that a folder goes with everything in it and cannot be undone, Cancel and a destructive "Delete 3 and sync". The copies go to the transfer queue as one batch. Footer: Compare again and Close. A folder on one side only is one row; files compare by size and modification time.
- **Auto-upload** (a folder-with-arrow toolbar toggle, `primary` on `accent` while on) picks a local folder and uploads its later changes into the folder shown: a bar above the Remote edits rows shows `local → remote` and a muted count line (uploaded, renamed, deletes not copied; the last failure in `destructive`) with an outline Stop. When it stops by itself (Connection dropped, folder gone) the line says why in `destructive` with Turn on again and a dismiss icon; it never resumes by itself. In a panel opened with sudo it is refused with a `destructive` line instead of asking for a folder.
- **Show another Host's File panel** opens a second File panel for a connected Host with an open Terminal. The panels stack in the right dock and sit side by side in the bottom dock. Drop selected entries into the other panel or onto a folder row there. Copy and Paste also work when switching Terminal tabs. Transfers shows both Host names, with both full paths in the row tooltip.
- **Copy on the same Host.** Copy, then Paste in a panel of the same Host (another folder, or another panel on that Host) copies there without a transfer: the Host copies it itself where it can, else through this computer. It never replaces an entry; pasted into its own folder a copy is named `name (1).ext`. The footer says "Copying items…" while it runs, the copies are selected, and entries that failed are listed in the same dialog as failed moves ("Items that could not be copied"). An elevated panel copies as root (through this computer) without asking: nothing is replaced.
- **New symbolic link…** (row menu, where the file system can make links) opens a dialog with the link's name (`name-link`, focused) and its target in mono (the row's full path), both editable; the target is stored as typed, so a relative one is relative to the folder. The link is created in the folder shown and selected; a taken name is refused.

### Elevated file access

A Host with Elevated file access on (Host editor, Advanced) opens every File panel through `sudo` (ADR 0005). The marks use existing tokens only:

- **Marks.** While the panel is elevated its header shows a persistent "sudo" badge (mono `text-xs` in `warning`, 1px `warning` border, 4px corners, 16px tall) before the toolbar, and the breadcrumb's root segment is tinted (`warning` text on `warning/15%`). Transfer rows and Remote edit rows that use an elevated session show the same badge.
- **Password.** sudo's question is the connect prompt dialog: "sudo password on <Host>", a password field labelled with the account sudo asked for, a muted line saying it is never saved, Cancel and Continue. There is no save checkbox. A wrong answer asks again with the `destructive` retry line; the third fails.
- **Failure.** If elevation is cancelled or fails, the panel stays closed with the reason (sudo's output, when there is some, in a muted mono box, at most a few lines, scrolling) and two outline buttons: Retry and Open as <user>, which opens an ordinary session for that panel until it closes. It never falls back by itself, and a reconnect does not ask again until Retry.
- **Confirmations.** Delete, permissions and ownership, the move question and the transfer conflict dialog show the line "Runs as root through sudo on <Host>." in `warning` with a shield icon, under the title.
- **Extra questions, only while elevated.** Dropping files from the system onto the panel, the Upload button and copying from another Host's panel into it ask first: "Upload 3 items as root?" with the destination in mono, Cancel (focused) and Upload. Moving entries by drag or by cut and paste asks first ("Move 2 items as root?", "Into <path>", Cancel focused, Move). The conflict dialog's checkbox holds only Skip and Keep both for the rest of the batch; Replace and Replace if newer are answered for one file each, and the Transfers setting that replaces without asking does not apply. Delete always asks. New files and folders, downloads and saves of a Remote edit do not ask.
- **Save with sudo.** A Remote edit row whose upload was refused (or an elevated edit whose panel session ended) shows an outline **Save with sudo** button beside Retry, disabled while its save runs. It asks sudo's password in the same dialog, writes once and closes that session; the edit stays an ordinary edit and the next refusal offers the button again. Cancelling leaves the row as it was. When visudo rejects a sudoers file the row says so in `destructive` and shows visudo's output in the same muted mono box as the panel's failure; the file is untouched.
- Compress and extract (which run commands as the login user) are hidden and named in the panel's "not available here" note.

### Transfer row

- Queued and running rows offer Pause beside Cancel. Paused rows keep their progress bar, show Paused in the detail line, and offer Resume beside Cancel. Transfers waiting on a destination conflict can be paused from the conflict dialog.
- The conflict dialog names the destination (Host, then the path in a `muted` monospace box) and below it, in two columns, the file being copied and the one already there: size (`formatSize`) and modification time in the locale's medium date and short time, "Unknown time" when the server gives none, and a `foreground` "Newer" beside the later one. A checkbox, cleared for every question, makes the answer hold for the rest of the batch (the files of one upload, download or copy request). The footer buttons are Skip, Keep both, Replace if newer (outline) and Replace (primary, focused); closing the dialog skips. Settings → Transfers → When a file already exists (Ask, Replace, Skip, Keep both, Replace if newer; Ask by default) settles conflicts without the dialog.
- A paused transfer frees its queue slot after the current write closes. Resume takes the next available slot in queue order and verifies any staged bytes before continuing. An overwrite that writes directly to the destination finishes its current file before pausing.
- Queued rows add an Order in queue button (list icon) before Pause. Its menu moves the row to the top or bottom of the line, or one place up or down; moves past either end are disabled. Queued rows are listed in the order they will start, in the places queued rows take, so other rows never move.
- Both transfer lists have a When all transfers finish menu in their header (Do nothing, Notify me, Quit SSH Astra). It is one setting for every Window, disabled while nothing is unfinished (paused transfers count as unfinished), and clears itself once it runs. While set, its icon (a bell or a power symbol) uses `primary` and its label names the action. Notify posts a desktop notification even while a Window has focus. Quit brings a Window forward with a dialog: a 10-second countdown with Don't quit (focused) and Quit now; while Terminals or Port forwards run in any Window it lists their counts instead and waits for Quit.

### Global Transfers pane

The status bar's transfer summary and the command palette open or focus the same Transfers tab. The summary shows the current count and speed while transfers run and stays available when the queue is idle. While a speed limit is set it ends with a warning-coloured gauge and the limit (`1 MiB/s`), whose title and the segment's description say "Speed limit". The pane fills the workspace on the surface colour and uses the same rows and actions as the File panel's transfer list.

The All, In progress, Failed and Completed filters sit above the scrolling list. In progress includes paused transfers and those waiting for a conflict decision. Groups use the destination Host for uploads and the source Host for downloads and Host-to-Host copies. A copy row shows both Host names.

Clear completed removes successful rows across Hosts. Completed downloads have a folder button labeled “Show in file manager” that reveals the local destination.

### Menus, tooltips, dialogs
- **Menus:** `raised` fill, 1px border, 8px radius, 4px padding, `shadow-overlay`; items 6px radius, `accent` on focus, destructive items red.
- **Tooltips:** inverted (foreground fill, ground text), `text-xs`, 8px radius.
- **Dialogs:** `raised`, 1px border, 14px radius, 24px padding, max 512px, `shadow-overlay` over the overlay scrim; footer buttons right-aligned, primary last.

### Quit confirmation

Show the quit dialog when the app menu, its accelerator, or the last window's close control would interrupt Connections, unfinished transfers, or running Port forwards. Use ⌘Q on macOS and Ctrl+Shift+Q on Windows and Linux. List each count, including zero, and count each Connection once across its Terminals, File panels, and Port forwards. Focus Cancel on open and place the destructive Quit button last. An idle workspace quits immediately.

Settings → Appearance has an independent Confirm app quit control that defaults to On. Turning it off allows immediate quit. The Terminal close confirmation has its own preference, and Update and restart confirms the restart in the update dialog.

### Update dialog

When an automatic startup check finds a newer version, show a non-blocking floating offer card in the bottom-right toast stack (popover surface, `primary/35` border, `shadow-overlay`) with View update and Later, highlight the status bar (and Focus mode pill) entry as a compact `primary` button ("Update to …"), show an inline update card in Settings → Updates with release notes and a primary Update now button, and mark the Settings rail item and Updates category with a `primary` dot. Manual checks (Settings → Updates, command palette, macOS menu) open the update dialog immediately when a newer version is found, and report up-to-date or failed checks inline in Settings → Updates and as a toast.

Selecting the update entry opens the update dialog to see its version number and scroll through the release notes. Render Markdown as formatted text, omit embedded HTML and images, and open HTTP and HTTPS links in the system browser. The updater manifest carries the draft release’s notes at build time.

Show live counts for Connections, unfinished transfers (including paused transfers) and running Port forwards. Focus Later when the dialog opens. Later closes it and keeps the offer in the status bar and Settings → Updates. Update and restart is the primary action. Both the status bar and Settings → Updates show download and restart progress, and a failed install highlights a retry entry.

### Host editor
- **Basic information** is always visible and includes the name, address, port, user, authentication, Group, Tags, and Jump host. New Hosts start with Automatic authentication. The private key field appears when Private key is selected. Group shows the current location or the selected destination for a new Host. Use the Host list's move action to change a saved Host's Group.
- The Tags field suggests Tags already used on other Hosts. Press Enter or use Add Tag to add the typed value. Added Tags wrap above the input as 24px `muted` chips with a labelled remove button. The note below the field shows the limit of ten Tags and 32 characters per Tag.
- **Advanced** is a full-width disclosure below Basic information. It starts collapsed and contains Identities only, Terminal colours, the File panel folder, and the action to clear a saved Host's credentials. Agent forwarding and X11 forwarding sit together there, each with what it lets programs on the Host do in the muted line under it. A save error attached to an advanced field opens the section, displays the message by the field, and moves focus to it.
- **Key file** has a key icon button beside it: a menu of the SSH keys in `~/.ssh` (name in mono, type muted) and Browse…, which fills the field.
- **Test connection** is an outlined action in the footer. The result appears above the footer with a muted progress message, a success message, or the standard Connection error panel. Above it the test lists each hop's steps as the Connection view does (`ConnectionSteps`, no shell step): resolve address, knock on ports (when the Host has a sequence), reach server, verify host key, log in. Through a Jump host, a proxy or a ProxyCommand the first two run there, so they show as one step that says where it runs from.

### Key sign-in setup

"Set up key sign-in…" in a saved Host's menu opens a 480px dialog. It offers one SSH key, an Ed25519 one first, with its comment and fingerprint under the field, or Create a new key, which shows the new-key fields in place. Set up turns the body into a bordered list of steps like the Connection view's: a `warning` spinner while the key is added and checked, then a `success` check, a `destructive` alert (the server refused the key) or a `warning` triangle (the check did not finish) with the fact in words.

A line under the steps says what it means for the Host: it now signs in with the key, or its settings are unchanged. A refusal lists the usual causes on the server; a check that did not finish shows the Connection error panel with what stopped it. Where the key cannot be added automatically the dialog says so and offers Copy public key; a script that failed shows the Host's output in a mono `muted` block. Setup stops before adding anything when the Host, or a Jump host on its way, is still connected with its earlier address, user, Jump host or proxy (the line names that Host), and changes nothing when the Host already lists the key with options of its own (a fixed command, say); each has its own line saying what to do. Closing the dialog refuses its questions, shown or waiting; if the setup ends anyway, a toast says how, as an error unless the Host now signs in with the key.

### Host import

Import Hosts opens the same source picker from Home, the Hosts sidebar, and the command palette. The OpenSSH option reads `~/.ssh/config` directly. Choose a file… and Choose a folder… open the native picker; their descriptions name the sources of each kind, and the source is told by the content. When no source fits, a line under the buttons says so and lists that kind's sources as buttons with their descriptions (the CSV headers, the PuTTY Sessions registry key, the MobaXterm export formats, the WindTerm `user.sessions` file, the electerm bookmarks export, the session folders, FinalShell's `conn` folder), which read the same path. Cancelling the native picker returns to the source picker. The preview of a file or folder shows Read as, a segmented control of that kind's sources, to read it again as another.

Reading the source opens the preview; nothing is saved until Import. A filter field and a check-all box ("12 of 40 checked") sit over a bordered list of 52px rows, virtualized: a checkbox, the name and the mono `user@address:port` (stand-ins in privacy mode), then one muted truncated line (full text as its tooltip) with its status (name already used here, a duplicate entry, already imported from this config), the Host that needs it as a Jump host (then it stays checked and disabled), Group, Jump host, Port forwards, ProxyCommand and each omitted setting. Duplicates and already imported entries cannot be checked. When a checked Host's name is already used, a segmented control chooses Skip or Keep both (a numbered name such as web (2)), with the same words as Backup restore. Below come each checked Host's ProxyCommand as literal shell text, then collapsed lists of entries not imported and settings not imported (CSV and MobaXterm problems by source line, PuTTY by session or registry line, values never shown), and "To import: 3 · To skip: 1". Import closes the dialog with the summary toast; Cancel saves nothing.

### Connection view
A remote Terminal pane shows a scrollable Connection view on the workspace surface until its shell opens. The progress list groups steps by Host in route order, including each named Jump host. Reach server, Verify host key and Log in apply to each hop. Open shell applies to the destination. An extra step appears while this pane waits for another connection attempt.

Rows pair a status icon and explicit status text with the current authentication method and right-aligned elapsed time. The active icon uses `warning`, completed icons use `success`, and the failed row uses `destructive`. The existing Connection error panel explains the failure. Retry is the primary action and starts a new attempt in the same pane. Edit Host opens the Host editor, and Close closes the pane.

While a connected Terminal's Connection health is not normal, a popover-surface bar with `shadow-overlay` and an 8px radius sits centred 8px below its top edge (`ConnectionHealthBanner`): slow shows a `warning` signal icon, "Slow connection" and a muted line; unresponsive shows a `destructive` wifi-off icon, "Not responding", a muted line saying keystrokes wait, and an outline Disconnect button. It ends the whole Connection (scoping it to one pane would leave the others frozen on it), so when other Terminals, running Port forwards or Connect only use it, a dialog first names them (and File panels and transfers on the Host) with Cancel focused and a `destructive` Disconnect. Its Terminals do not reconnect by themselves: each shows the disconnected overlay ("You disconnected this Host…") with Reconnect. The tab's Connection dot turns `warning` (slow) or a pulsing `destructive` (unresponsive) and its label names the state; the status bar's Host segment does the same, with the state as text after the name.

If the Connection drops, a scrollable overlay covers the Terminal and shows the attempt count and the same progress list for the current attempt. After the final failure, the overlay keeps that attempt's steps and the error text with the Reconnect button.

Both the Connection view and the overlay offer a ghost Connection details button. It opens a dialog with the Connection details as selectable mono text in a `muted` block and a Copy button; the text follows steps still coming in. In privacy mode every address in it, the target line too, shows its stand-in, and the copy is the text as shown.

While tmux runs in control mode in a Terminal (tmux view), a `text-xs` muted status row with a 1px `border` top rule sits below the Terminal, like the Shell integration notice: "tmux view: …" and an outline `xs` Detach button (refused in browse mode). The screen above keeps what it showed before tmux started. When a new shell cannot return to the tmux session (it is gone), a dim (SGR 2) line written on the Terminal says so.

### Security surfaces
- **Fingerprint block:** `muted` fill, 1px border, 10px radius, 12px by 14px padding; a `text-xs` muted label above the fingerprint in mono, breaking anywhere, selectable.
- **Unknown host key.** The confirmation shows the fingerprint and offers Reject, Trust for this run, and Save and trust. A changed or revoked key displays an error.
- **Connection error panel:** 10px radius, 12px by 14px padding, destructive at 8% (12% dark) fill and a 30% destructive border. A host key mismatch is red and blocks.

## Do's and Don'ts

### Do:
- **Do** style components with semantic tokens only (`bg-background`, `bg-sidebar`, `bg-surface`, `bg-popover`, `bg-muted`, `bg-accent`, `bg-selected`, `text-muted-foreground`, `border`, `ring`, `bg-terminal-background`, `bg-ansi-*`, `text-ansi-*-ink`, `text-success`, `text-warning`, `text-destructive`); derive a new role in `src/index.css` from `--ui-*`.
- **Do** add a theme as a complete `AppTheme` (twelve ui roles plus the full Terminal palette, all `#rrggbb`) and run `src/theme/themes.test.ts`; adjust colours until every AA pair passes.
- **Do** paint a Host's identity only through `hostHue` and `hueClasses` (tile, dot, line), so every theme recolours it.
- **Do** show Connection state wherever a Host appears: green connected, amber connecting (pulsing), red disconnected or host key mismatch, always named in text, `sr-only` or tooltip.
- **Do** keep chrome rows at 34px, panels flush with 6px gutters that are the resize handles, and the status bar at 24px.
- **Do** use the overridden Tailwind sizes (`text-xs` 11.5px, `text-sm` 13px, `text-base` 14px, `text-lg` 15px) and the radius scale (6 / 8 / 10 / 14px).
- **Do** build icon-only controls with `IconButton` and a `label`; give every interactive element a visible `:focus-visible` ring (`ring`, 3px halo).
- **Do** respect `prefers-reduced-motion`: the base layer reduces every animation and transition to near zero.
- **Do** capitalise GLOSSARY.md terms in English copy (Host, Group, Tag, Jump host, Connection, Known host, Terminal, Local terminal, File panel, Port forward), write everything else in sentence case, and put all copy behind i18n keys in all three locales.

### Don't:
- **Don't** put literal colours, Tailwind palette colours or arbitrary colour values in components; literal hex belongs in the theme and Terminal palette definitions under `src/theme`.
- **Don't** give a theme a colour the Terminal and chrome don't share, or recolour the Terminal without the chrome: one theme paints the whole window.
- **Don't** use primary for decoration, a Host hue for state, or a state colour for identity.
- **Don't** float work panels on shadows, or use shadows other than `shadow-panel` and `shadow-overlay`.
- **Don't** use mono outside the Terminal, addresses, paths, fingerprints and quoted commands.
- **Don't** use uppercase or letter-spaced labels, or set font sizes outside the overridden scale.
- **Don't** reach for a modal first: dialogs are for security confirmations, destructive confirmations and the Host editor.
