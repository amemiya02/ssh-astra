import { describe, expect, it } from "vitest";
import sample from "@/theme/fixtures/sample.itermcolors?raw";
import { parseItermColors } from "@/theme/iterm-colors";
import { emptyHostForm, hostFormFrom, parseHostForm } from "./hostForm";

const valid = {
  ...emptyHostForm,
  name: " web ",
  address: " 10.0.0.5 ",
  port: "2222",
  user: " deploy ",
  authType: "password" as const,
};

describe("parseHostForm", () => {
  it("turns the form into a trimmed HostDraft with password auth", () => {
    expect(parseHostForm(valid)).toEqual({
      ok: true,
      draft: { name: "web", address: "10.0.0.5", port: 2222, user: "deploy", auth: { type: "password" }, jumpHost: null, identitiesOnly: false, forwardAgent: false, allowLegacyAlgorithms: false, openOnStartup: false },
    });
  });

  it("keeps the chosen Jump host", () => {
    const result = parseHostForm({ ...valid, jumpHost: "bastion-id" });
    expect(result.ok && result.draft.jumpHost).toBe("bastion-id");
  });

  it("can test a draft before the user chooses a display name", () => {
    const input = { ...valid, name: " " };
    const result = parseHostForm(input, "test");
    expect(result.ok && result.draft.name).toBe("10.0.0.5");
    expect(parseHostForm(input)).toEqual({ ok: false, errors: { name: "required" } });
  });

  it("leaves an empty port to the Host's Groups (else 22)", () => {
    const result = parseHostForm({ ...valid, port: " " });
    expect(result.ok && "port" in result.draft).toBe(false);
  });

  it("needs no user when a Group gives one", () => {
    const result = parseHostForm({ ...valid, user: " " }, "save", { user: true });
    expect(result.ok && result.draft.user).toBe("");
  });

  it.each(["-1", "1.5", "4294967296"])("rejects invalid keepalive seconds %s", (keepaliveSeconds) => {
    expect(parseHostForm({ ...valid, keepaliveSeconds })).toEqual({
      ok: false,
      errors: { keepaliveSeconds: "keepaliveSeconds" },
    });
  });

  it("reports every missing or invalid field", () => {
    const result = parseHostForm({ ...valid, name: "", address: " ", port: "70000", user: "" });
    expect(result).toEqual({ ok: false, errors: { name: "required", address: "required", user: "required", port: "port" } });
    expect(parseHostForm({ ...valid, port: "22a" })).toEqual({ ok: false, errors: { port: "port" } });
    expect(parseHostForm({ ...valid, port: "0" })).toEqual({ ok: false, errors: { port: "port" } });
  });

  it("keeps a trimmed private key path for key auth", () => {
    const result = parseHostForm({ ...valid, authType: "key", identityFile: " ~/.ssh/id_ed25519 " });
    expect(result.ok && result.draft.auth).toEqual({ type: "key", identityFile: "~/.ssh/id_ed25519" });
  });

  it("requires the key path only for key auth", () => {
    expect(parseHostForm({ ...valid, authType: "key", identityFile: " " })).toEqual({
      ok: false,
      errors: { identityFile: "required" },
    });
    const password = parseHostForm({ ...valid, identityFile: "~/.ssh/ignored" });
    expect(password.ok && password.draft.auth).toEqual({ type: "password" });
  });
});

describe("hostFormFrom", () => {
  it("round-trips a saved Host through the form", () => {
    const host = {
      id: "1", name: "db", tags: ["Database"], address: "db.local", port: 22, user: "root",
      auth: { type: "password" as const }, jumpHost: "2", groupId: null, forwards: [],
      agentAccess: "approval" as const,
    };
    const form = hostFormFrom(host);
    expect(form).toEqual({
      name: "db",
      address: "db.local",
      port: "22",
      user: "root",
      tags: ["Database"],
      jumpHost: "2",
      authType: "password",
      identityFile: "",
      identitiesOnly: false,
      forwardAgent: false, forwardX11: false, allowLegacyAlgorithms: false, openOnStartup: false, durableTerminal: false, elevatedFiles: false,
      agentAccess: "approval",
      inTerminalDownloads: "ask",
      terminalCharset: "utf8",
      terminalBackspace: "del",
      postLoginCommands: [],
      notes: "",
      terminalDirectoryMode: "home",
      terminalDirectory: "",
      terminalType: "",
      environment: [],
      terminalDelete: "vt220",
      altKey: "setting",
      idleKeepalive: false,
      idleKeepaliveSeconds: "300",
      portKnock: "",
      portKnockDelayMs: "200",
    });
    expect(parseHostForm(form)).toEqual({ ok: true, draft: { ...host, id: undefined, groupId: undefined, forwards: undefined, identitiesOnly: false, forwardAgent: false, allowLegacyAlgorithms: false, openOnStartup: false } });
    const revoked = parseHostForm({ ...form, agentAccess: "off" });
    expect(revoked.ok && revoked.draft.agentAccess).toBeUndefined();
  });

  it("round-trips post-login commands with their delays and texts, leaving empty rows out", () => {
    const postLoginCommands = [
      { command: " tmux attach" },
      { command: "sudo -i", delayMs: 1500, waitFor: "Password: " },
      { command: "", waitFor: "Press Enter" },
    ];
    const host = {
      id: "1", name: "db", address: "db.local", port: 22, user: "root",
      auth: { type: "password" as const }, jumpHost: null, groupId: null, forwards: [], postLoginCommands,
    };
    const form = hostFormFrom(host);
    expect(form.postLoginCommands).toEqual([
      { command: " tmux attach", delaySeconds: "", waitFor: "" },
      { command: "sudo -i", delaySeconds: "1.5", waitFor: "Password: " },
      { command: "", delaySeconds: "", waitFor: "Press Enter" },
    ]);
    const rows = [...form.postLoginCommands, { command: "  ", delaySeconds: "3", waitFor: "" }];
    const result = parseHostForm({ ...form, postLoginCommands: rows });
    expect(result.ok && result.draft.postLoginCommands).toEqual(postLoginCommands);
    const none = parseHostForm({ ...form, postLoginCommands: [{ command: "", delaySeconds: "", waitFor: "" }] });
    expect(none.ok && "postLoginCommands" in none.draft).toBe(false);
  });

  it.each(["-1", "abc", "61", "1e3"])("refuses a post-login delay of %s seconds", (delaySeconds) => {
    const result = parseHostForm({ ...valid, postLoginCommands: [{ command: "ls", delaySeconds, waitFor: "" }] });
    expect(result).toEqual({ ok: false, errors: { postLoginCommands: "loginDelay" } });
  });

  it("round-trips a key Host through the form", () => {
    const auth = { type: "key" as const, identityFile: "/keys/id_rsa" };
    const host = { id: "2", name: "db", address: "db.local", port: 22, user: "root", auth, identitiesOnly: true, forwardAgent: true, forwardX11: true, allowLegacyAlgorithms: true, openOnStartup: true, jumpHost: null, groupId: null, forwards: [] };
    const form = hostFormFrom(host);
    expect(form).toMatchObject({ authType: "key", identityFile: "/keys/id_rsa", identitiesOnly: true, forwardAgent: true, forwardX11: true, allowLegacyAlgorithms: true, openOnStartup: true });
    expect(parseHostForm(form)).toEqual({ ok: true, draft: { ...host, id: undefined, groupId: undefined, forwards: undefined } });
  });

  it("round-trips a Durable Terminal Host and leaves the choice out when off", () => {
    const host = { id: "3", name: "build", address: "build.local", port: 22, user: "ci", auth: { type: "auto" as const }, durableTerminal: true, jumpHost: null, groupId: null, forwards: [] };
    const form = hostFormFrom(host);
    expect(form.durableTerminal).toBe(true);
    const saved = parseHostForm(form);
    expect(saved.ok && saved.draft.durableTerminal).toBe(true);
    const off = parseHostForm({ ...form, durableTerminal: false });
    expect(off.ok && "durableTerminal" in off.draft).toBe(false);
    expect(hostFormFrom({ ...host, durableTerminal: undefined }).durableTerminal).toBe(false);
  });

  it("round-trips a Host's own Terminal options and leaves the defaults out", () => {
    const host = {
      id: "4", name: "app", address: "app.local", port: 22, user: "deploy", auth: { type: "auto" as const }, jumpHost: null, groupId: null, forwards: [],
      terminalDirectory: { type: "path" as const, path: "~/app" },
      terminalType: "vt220",
      environment: [{ name: "LANG", value: "C.UTF-8" }],
      terminalDelete: "del" as const,
      altKey: "meta" as const,
    };
    const form = hostFormFrom(host);
    expect(form).toMatchObject({
      terminalDirectoryMode: "path", terminalDirectory: "~/app", terminalType: "vt220",
      environment: [{ name: "LANG", value: "C.UTF-8" }], terminalDelete: "del", altKey: "meta",
    });
    const saved = parseHostForm({ ...form, terminalType: " vt220 ", environment: [...form.environment, { name: " ", value: "" }] });
    expect(saved.ok && saved.draft).toMatchObject({
      terminalDirectory: { type: "path", path: "~/app" }, terminalType: "vt220",
      environment: [{ name: "LANG", value: "C.UTF-8" }], terminalDelete: "del", altKey: "meta",
    });
    const follows = parseHostForm({ ...form, terminalDirectoryMode: "filePanel" });
    expect(follows.ok && follows.draft.terminalDirectory).toEqual({ type: "filePanel" });
    expect(hostFormFrom({ ...host, terminalDirectory: { type: "filePanel" } }).terminalDirectoryMode).toBe("filePanel");

    const defaults = parseHostForm({ ...form, terminalDirectoryMode: "home", terminalType: "", environment: [], terminalDelete: "vt220", altKey: "setting" });
    for (const field of ["terminalDirectory", "terminalType", "environment", "terminalDelete", "altKey"]) {
      expect(defaults.ok && field in defaults.draft).toBe(false);
    }
  });

  it.each([
    [{ terminalDirectoryMode: "path" as const, terminalDirectory: "logs" }, "terminalDirectory"],
    [{ terminalDirectoryMode: "path" as const, terminalDirectory: " " }, "terminalDirectory"],
    [{ terminalType: "xterm 256" }, "terminalType"],
    [{ environment: [{ name: "1A", value: "x" }] }, "environment"],
    [{ environment: [{ name: "A", value: "1" }, { name: "A", value: "2" }] }, "environment"],
    [{ environment: [{ name: "", value: "orphan" }] }, "environment"],
    [{ idleKeepalive: true, idleKeepaliveSeconds: "9" }, "idleKeepaliveSeconds"],
    [{ idleKeepalive: true, idleKeepaliveSeconds: "3601" }, "idleKeepaliveSeconds"],
    [{ idleKeepalive: true, idleKeepaliveSeconds: "1.5" }, "idleKeepaliveSeconds"],
  ])("refuses Terminal options a shell cannot use: %o", (change, field) => {
    const result = parseHostForm({ ...valid, ...change });
    expect(result.ok).toBe(false);
    expect(!result.ok && Object.keys(result.errors)).toEqual([field]);
  });

  it("round-trips idle keepalive and leaves it out when off", () => {
    const host = { id: "6", name: "db", address: "db.local", port: 22, user: "ops", auth: { type: "auto" as const }, idleKeepaliveSeconds: 120, jumpHost: null, groupId: null, forwards: [] };
    const form = hostFormFrom(host);
    expect(form).toMatchObject({ idleKeepalive: true, idleKeepaliveSeconds: "120" });
    const saved = parseHostForm({ ...form, idleKeepaliveSeconds: " 240 " });
    expect(saved.ok && saved.draft.idleKeepaliveSeconds).toBe(240);
    // Off keeps no interval, and an interval typed while off is not checked.
    const off = parseHostForm({ ...form, idleKeepalive: false, idleKeepaliveSeconds: "x" });
    expect(off.ok && "idleKeepaliveSeconds" in off.draft).toBe(false);
    expect(hostFormFrom({ ...host, idleKeepaliveSeconds: undefined })).toMatchObject({ idleKeepalive: false, idleKeepaliveSeconds: "300" });
  });

  it("round-trips a port knocking sequence with its protocols and wait", () => {
    const host = {
      id: "7", name: "db", address: "db.local", port: 22, user: "ops", auth: { type: "auto" as const }, jumpHost: null, groupId: null, forwards: [],
      portKnock: { ports: [{ port: 7001, protocol: "tcp" as const }, { port: 7002, protocol: "udp" as const }], delayMs: 500 },
    };
    const form = hostFormFrom(host);
    expect(form).toMatchObject({ portKnock: "7001, 7002/udp", portKnockDelayMs: "500" });
    const saved = parseHostForm({ ...form, portKnock: " 7001/TCP 7002/udp,9000 " });
    expect(saved.ok && saved.draft.portKnock).toEqual({
      ports: [{ port: 7001, protocol: "tcp" }, { port: 7002, protocol: "udp" }, { port: 9000, protocol: "tcp" }],
      delayMs: 500,
    });
    // An empty sequence knocks on nothing, whatever the wait says.
    const none = parseHostForm({ ...form, portKnock: " ", portKnockDelayMs: "x" });
    expect(none.ok && "portKnock" in none.draft).toBe(false);
    expect(hostFormFrom({ ...host, portKnock: undefined })).toMatchObject({ portKnock: "", portKnockDelayMs: "200" });
  });

  it.each([
    [{ portKnock: "7001, 0" }, "portKnock"],
    [{ portKnock: "65536" }, "portKnock"],
    [{ portKnock: "7001/sctp" }, "portKnock"],
    [{ portKnock: "70a1" }, "portKnock"],
    [{ portKnock: Array.from({ length: 17 }, (_, i) => 7000 + i).join(",") }, "portKnock"],
    [{ portKnock: "7001", portKnockDelayMs: "5001" }, "portKnockDelayMs"],
    [{ portKnock: "7001", portKnockDelayMs: "1.5" }, "portKnockDelayMs"],
  ])("refuses a knocking sequence the core would refuse: %o", (change, field) => {
    const result = parseHostForm({ ...valid, ...change });
    expect(result.ok).toBe(false);
    expect(!result.ok && Object.keys(result.errors)).toEqual([field]);
  });

  it("round-trips Elevated file access and leaves it out when off", () => {
    const host = { id: "5", name: "web", address: "web.local", port: 22, user: "ops", auth: { type: "auto" as const }, elevatedFiles: true, jumpHost: null, groupId: null, forwards: [] };
    const form = hostFormFrom(host);
    expect(form.elevatedFiles).toBe(true);
    const saved = parseHostForm(form);
    expect(saved.ok && saved.draft.elevatedFiles).toBe(true);
    const off = parseHostForm({ ...form, elevatedFiles: false });
    expect(off.ok && "elevatedFiles" in off.draft).toBe(false);
    expect(hostFormFrom({ ...host, elevatedFiles: undefined }).elevatedFiles).toBe(false);
  });

  it("round-trips the kept answer for In-terminal downloads and leaves asking out", () => {
    const host = { id: "4", name: "web", address: "web.local", port: 22, user: "ci", auth: { type: "auto" as const }, inTerminalDownloads: "accept" as const, jumpHost: null, groupId: null, forwards: [] };
    const form = hostFormFrom(host);
    expect(form.inTerminalDownloads).toBe("accept");
    const saved = parseHostForm(form);
    expect(saved.ok && saved.draft.inTerminalDownloads).toBe("accept");
    const asking = parseHostForm({ ...form, inTerminalDownloads: "ask" });
    expect(asking.ok && "inTerminalDownloads" in asking.draft).toBe(false);
    expect(hostFormFrom({ ...host, inTerminalDownloads: undefined }).inTerminalDownloads).toBe("ask");
  });

  it("round-trips a Host's notes, trimmed, and leaves blank notes out", () => {
    const host = { id: "5", name: "web", address: "web.local", port: 22, user: "ci", auth: { type: "auto" as const }, notes: "Rack 4\nAsk Mei first", jumpHost: null, groupId: null, forwards: [] };
    const form = hostFormFrom(host);
    expect(form.notes).toBe("Rack 4\nAsk Mei first");
    const saved = parseHostForm({ ...form, notes: "  Rack 5\n" });
    expect(saved.ok && saved.draft.notes).toBe("Rack 5");
    const blank = parseHostForm({ ...form, notes: " \n " });
    expect(blank.ok && "notes" in blank.draft).toBe(false);
    expect(hostFormFrom({ ...host, notes: undefined }).notes).toBe("");
  });

  it("round-trips a Host's own Terminal colour scheme", () => {
    const host = {
      id: "1",
      name: "prod",
      address: "prod.local",
      port: 22,
      user: "root",
      auth: { type: "password" as const },
      jumpHost: null,
      groupId: null,
      forwards: [],
      terminalScheme: "ember",
    };
    const form = hostFormFrom(host);
    expect(form.terminalScheme).toBe("ember");
    expect(parseHostForm(form)).toEqual({ ok: true, draft: { ...host, id: undefined, groupId: undefined, forwards: undefined, identitiesOnly: false, forwardAgent: false, allowLegacyAlgorithms: false, openOnStartup: false } });
  });

  it("round-trips a Host's default directory, and a blank one opens the home directory", () => {
    const host = {
      id: "1",
      name: "web",
      address: "web.local",
      port: 22,
      user: "deploy",
      auth: { type: "password" as const },
      jumpHost: null,
      groupId: null,
      forwards: [],
      defaultDirectory: "/srv/www",
    };
    const form = hostFormFrom(host);
    expect(form.defaultDirectory).toBe("/srv/www");
    expect(parseHostForm({ ...form, defaultDirectory: " ~/app " })).toMatchObject({
      ok: true,
      draft: { defaultDirectory: "~/app" },
    });
    const blank = parseHostForm({ ...form, defaultDirectory: "  " });
    expect(blank.ok && "defaultDirectory" in blank.draft).toBe(false);
  });

  it("drops a scheme this build does not know, so the Host follows the global scheme", () => {
    const host = { id: "1", name: "a", address: "b", port: 22, user: "c", auth: { type: "password" as const }, jumpHost: null, groupId: null, forwards: [] };
    expect(hostFormFrom({ ...host, terminalScheme: "retired" }).terminalScheme).toBeUndefined();
  });

  it("round-trips a Host's imported scheme while the palette is available", () => {
    const terminalScheme = "imported:sample";
    const host = {
      id: "1", name: "prod", address: "prod.local", port: 22, user: "root",
      auth: { type: "password" as const }, jumpHost: null, groupId: null, forwards: [], terminalScheme,
    };
    const imported = [{ id: terminalScheme, name: "Sample", palette: parseItermColors(sample)! }] as const;
    expect(parseHostForm(hostFormFrom(host, imported))).toMatchObject({ ok: true, draft: { terminalScheme } });
    expect(hostFormFrom(host).terminalScheme).toBeUndefined();
  });

  it("starts new Hosts without a port of their own", () => {
    expect(emptyHostForm.port).toBe("");
  });

  it("leaves blank what a Host takes from its Groups, so saving keeps it inherited", () => {
    const host = {
      id: "1", name: "web", address: "web.local", port: 2200, user: "deploy", auth: { type: "password" as const },
      jumpHost: "bastion", groupId: "prod", forwards: [], keepaliveSeconds: 15, terminalScheme: "ember",
      tags: ["prod"], proxy: { mode: "direct" as const },
      inherited: { user: "prod", port: "prod", jumpHost: "prod", keepaliveSeconds: "prod", terminalScheme: "prod", tags: "prod", proxy: "prod" },
    };
    const form = hostFormFrom(host);
    expect(form).toMatchObject({ user: "", port: "", jumpHost: "", tags: [] });
    expect(form.keepaliveSeconds).toBeUndefined();
    expect(form.terminalScheme).toBeUndefined();
    expect(form.proxy).toBeUndefined();
    expect(hostFormFrom({ ...host, inherited: { port: null } }).port).toBe("");
    expect(hostFormFrom({ ...host, inherited: undefined })).toMatchObject({ user: "deploy", port: "2200", jumpHost: "bastion", tags: ["prod"] });
  });

  it("starts new Hosts with automatic authentication and no identity file", () => {
    const result = parseHostForm({
      ...emptyHostForm,
      name: "web",
      address: "10.0.0.5",
      user: "deploy",
    });
    expect(result.ok && result.draft.auth).toEqual({ type: "auto" });
  });
});

it("writes a direct or custom first-hop proxy choice to the Host draft", () => {
  const direct = parseHostForm({ ...valid, proxy: { mode: "direct", address: "", port: "", username: "" } });
  expect(direct).toMatchObject({ ok: true, draft: { proxy: { mode: "direct" } } });

  const proxy = { mode: "socks5", address: "[2001:db8::1]", port: "1080", username: "dev" } as const;
  expect(parseHostForm({ ...valid, proxy })).toMatchObject({
    ok: true,
    draft: { proxy: { mode: "override", config: { kind: "socks5", address: "[2001:db8::1]", port: 1080, username: "dev" } } },
  });
  const invalid = { ...valid, proxy: { ...proxy, address: "[::1]:1080" } };
  expect(parseHostForm(invalid)).toMatchObject({ ok: false, errors: { proxyAddress: "proxyAddress" } });
  expect(parseHostForm({ ...invalid, jumpHost: "jump" }, "test")).toMatchObject({ ok: true });
});

it("edits a Host's ProxyCommand and requires a command when that mode is selected", () => {
  const config = 'nc "%h" %p';
  const base = { address: "", port: "", username: "", mode: "proxyCommand" as const };
  const saved = parseHostForm({ ...valid, proxy: { ...base, command: ` ${config} ` } });
  expect(saved).toMatchObject({ ok: true, draft: { proxy: { mode: "proxyCommand", config } } });
  if (!saved.ok) throw new Error("Expected a saved Host draft");
  const form = hostFormFrom({ ...saved.draft, port: saved.draft.port ?? 22, id: "1", groupId: null, forwards: [] });
  expect(form.proxy).toMatchObject({ mode: "proxyCommand", command: config });
  expect(parseHostForm({ ...valid, proxy: { ...base, command: " " } })).toEqual({
    ok: false, errors: { proxyCommand: "proxyCommand" },
  });
});
