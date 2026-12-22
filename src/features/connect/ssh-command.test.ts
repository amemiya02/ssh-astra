import { describe, expect, it } from "vitest";
import type { Host } from "@/lib/ipc/hosts";
import { isSshCommand, isSshLink, parseSshCommand, sshCommandHost, type SshCommandHost } from "./ssh-command";

function host(id: string, name: string, address: string, extra: Partial<Host> = {}): Host {
  return { id, name, address, port: 22, user: "admin", auth: { type: "auto" }, jumpHost: null, groupId: null, forwards: [], ...extra };
}

const bastion = host("bastion-id", "bastion", "10.0.0.1");
const saved = [bastion, host("web-id", "web", "web.example.test", { user: "deploy", port: 2200 })];

/** Parses `text` and builds its Host draft against `hosts`. */
function draft(text: string, hosts: readonly Host[] = saved): SshCommandHost | undefined {
  const command = parseSshCommand(text);
  return command && sshCommandHost(command, hosts);
}

describe("isSshCommand", () => {
  it.each(["ssh host", "  ssh -p 2 host", "/usr/bin/ssh host", "ssh.exe host", "$ ssh host"])("recognizes %j", (text) => {
    expect(isSshCommand(text)).toBe(true);
  });

  it.each(["ssh", "sshd host", "scp a b", "host", "ssh://host", "web ssh host"])("does not take %j", (text) => {
    expect(isSshCommand(text)).toBe(false);
  });

  it("tells an ssh:// link apart", () => {
    expect(isSshLink(" SSH://user@host:2222 ")).toBe(true);
    expect(isSshLink("ssh host")).toBe(false);
  });
});

describe("parseSshCommand", () => {
  it.each<[string, Partial<SshCommandHost>]>([
    ["ssh host", { target: { address: "host", port: 22 }, quick: true, unsupported: [] }],
    ["ssh user@host -p 2222", { target: { user: "user", address: "host", port: 2222 }, quick: true }],
    ["ssh -p2222 -l bob 192.0.2.7", { target: { user: "bob", address: "192.0.2.7", port: 2222 }, quick: true }],
    ["ssh -o Port=2022 -oUser=carol host", { target: { user: "carol", address: "host", port: 2022 }, quick: true }],
    ["ssh -o 'Port 2022' host", { target: { address: "host", port: 2022 } }],
    ["ssh -t user@host", { target: { user: "user", address: "host", port: 22 }, quick: true, unsupported: [] }],
    ["ssh -o HostName=192.0.2.9 alias", { target: { address: "192.0.2.9", port: 22 }, quick: true }],
    ["ssh ::1", { target: { address: "::1", port: 22 } }],
    ["$ ssh 'user@host'", { target: { user: "user", address: "host", port: 22 } }],
    ["ssh \\\n  -p 2200 \\\n  host", { target: { address: "host", port: 2200 } }],
  ])("reads the destination of %j", (text, expected) => {
    expect(draft(text)).toMatchObject(expected);
  });

  it("fills the Host form: identity file, agent forwarding, keepalive, legacy algorithms", () => {
    const result = draft(
      "ssh -i '~/.ssh/my key' -A -o IdentitiesOnly=yes -o ServerAliveInterval=15 -o HostKeyAlgorithms=+ssh-rsa deploy@app.example.test",
    )!;
    expect(result.quick).toBe(false);
    expect(result.form).toMatchObject({
      name: "app.example.test",
      address: "app.example.test",
      user: "deploy",
      port: "",
      authType: "key",
      identityFile: "~/.ssh/my key",
      identitiesOnly: true,
      forwardAgent: true,
      keepaliveSeconds: "15",
      allowLegacyAlgorithms: true,
    });
    expect(result.unsupported).toEqual([]);
  });

  it("names the Host after the alias when HostName gives the address", () => {
    expect(draft("ssh -o HostName=192.0.2.9 -p 2200 alias")!.form).toMatchObject({ name: "alias", address: "192.0.2.9", port: "2200" });
  });

  it("reads the three kinds of Port forward, as flags and as options", () => {
    const result = draft(
      "ssh -L 8080:localhost:80 -L 127.0.0.1:5432:db:5432 -R 9000:localhost:3000 -R 0.0.0.0:0:[::1]:22 -D 1080 " +
        "-o 'LocalForward [::1]:8443 internal:443' -o DynamicForward=localhost:1081 host",
    )!;
    expect(result.forwards).toEqual([
      { label: "", autoStart: true, type: "local", bindAddress: "", bindPort: 8080, remoteHost: "localhost", remotePort: 80 },
      { label: "", autoStart: true, type: "local", bindAddress: "127.0.0.1", bindPort: 5432, remoteHost: "db", remotePort: 5432 },
      { label: "", autoStart: true, type: "remote", bindAddress: "", bindPort: 9000, localHost: "localhost", localPort: 3000 },
      { label: "", autoStart: true, type: "remote", bindAddress: "0.0.0.0", bindPort: 0, localHost: "::1", localPort: 22 },
      { label: "", autoStart: true, type: "dynamic", bindAddress: "", bindPort: 1080 },
      { label: "", autoStart: true, type: "local", bindAddress: "::1", bindPort: 8443, remoteHost: "internal", remotePort: 443 },
      { label: "", autoStart: true, type: "dynamic", bindAddress: "localhost", bindPort: 1081 },
    ]);
    expect(result.quick).toBe(false);
    expect(result.unsupported).toEqual([]);
  });

  it("lists what it does not support instead of dropping it", () => {
    const result = draft(
      "ssh -v -C -4 -c aes128-ctr -o StrictHostKeyChecking=no -o ProxyCommand='nc %h %p' -L 0:db:5432 -D 0 " +
        "-L /tmp/s:/run/s -R 8080 -J a,b -i first -i second -Z host uptime -a",
    )!;
    expect(result.unsupported).toEqual([
      "-v", "-C", "-4", "-c aes128-ctr", "-o StrictHostKeyChecking=no", "-o ProxyCommand=nc %h %p",
      "-L 0:db:5432", "-D 0", "-L /tmp/s:/run/s", "-R 8080", "-J a,b", "-i second", "-Z", "uptime -a",
    ]);
    expect(result.form.identityFile).toBe("first");
    expect(result.form.jumpHost).toBe("");
    expect(result.target).toEqual({ address: "host", port: 22 });
  });

  it("turns agent forwarding off with -a and ForwardAgent=no", () => {
    expect(draft("ssh -o ForwardAgent=no host")!.form.forwardAgent).toBe(false);
    expect(draft("ssh -A -a host")!.form.forwardAgent).toBe(false);
    expect(draft("ssh -o ForwardAgent=no -A host")!.form.forwardAgent).toBe(true);
  });

  it.each([
    ["ssh -Y host", true, []],
    ["ssh -X -o ForwardX11Trusted=yes host", true, []],
    ["ssh -o ForwardX11=yes -o ForwardX11Trusted=true host", true, []],
    ["ssh -Y -x host", false, []],
    ["ssh -o ForwardX11=no -Y host", true, []],
    ["ssh -Y -o ForwardX11=no host", true, []],
    ["ssh -o ForwardX11Trusted=yes host", false, []],
    ["ssh -X host", false, ["-X"]],
    ["ssh -o ForwardX11=yes host", false, ["-o ForwardX11=yes"]],
    ["ssh -X -o ForwardX11Trusted=no host", false, ["-X"]],
    ["ssh -o ForwardX11=maybe host", false, ["-o ForwardX11=maybe"]],
  ])("turns X11 forwarding on only as trusted: %j", (text, forwardX11, unsupported) => {
    const result = draft(text)!;
    expect(result.form.forwardX11).toBe(forwardX11);
    expect(result.unsupported).toEqual(unsupported);
    expect(result.quick).toBe(!forwardX11);
  });

  it.each([
    "ssh", "ssh -p", "ssh -p 2222", "ssh 'host", "ssh -p x host", "ssh -p 70000 host", "ssh -l host",
    "ssh user:secret@host", "ssh -- -host", "ssh host/path", "scp host:a b", "ssh -o Port host",
  ])("refuses %j", (text) => {
    expect(draft(text)).toBeUndefined();
  });

  it("keeps an ssh:// destination for the link parser and never its password", () => {
    expect(parseSshCommand("ssh -p 2200 ssh://deploy:hunter2@host")?.destination).toEqual({ kind: "link", link: "ssh://deploy:hunter2@host" });
    const command = parseSshCommand("ssh -p 2200 ssh://deploy:hunter2@host")!;
    const result = sshCommandHost(command, [], { user: "deploy", address: "host", port: 22 });
    expect(result).toMatchObject({ target: { user: "deploy", address: "host", port: 2200 } });
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });
});

describe("Jump hosts", () => {
  it.each([
    ["ssh -J bastion host", "bastion-id"],
    ["ssh -J BASTION host", "bastion-id"],
    ["ssh -J 10.0.0.1 host", "bastion-id"],
    ["ssh -J admin@10.0.0.1:22 host", "bastion-id"],
    ["ssh -o ProxyJump=deploy@web.example.test:2200 host", "web-id"],
  ])("matches %j to a saved Host", (text, id) => {
    const result = draft(text)!;
    expect(result.form.jumpHost).toBe(id);
    expect(result.unmatchedJump).toBeUndefined();
    expect(result.quick).toBe(false);
  });

  it.each(["ssh -J other host", "ssh -J root@10.0.0.1 host", "ssh -J 10.0.0.1:2222 host"])("reports %j as matching no saved Host", (text) => {
    const result = draft(text)!;
    expect(result.form.jumpHost).toBe("");
    expect(result.unmatchedJump).toBe(text.split(" ")[2]);
  });

  it("does not guess between two saved Hosts with the same address", () => {
    const twins = [host("a", "one", "10.0.0.5"), host("b", "two", "10.0.0.5")];
    expect(draft("ssh -J 10.0.0.5 host", twins)!.unmatchedJump).toBe("10.0.0.5");
    expect(draft("ssh -J two host", twins)!.form.jumpHost).toBe("b");
  });

  it("never offers a Temporary Host as the Jump host", () => {
    const temporary = { ...host("t", "temp", "10.0.0.9"), temporary: true } as Host;
    expect(draft("ssh -J temp host", [temporary])!.unmatchedJump).toBe("temp");
  });

  it("treats ProxyJump=none as no Jump host", () => {
    expect(draft("ssh -o ProxyJump=none host")).toMatchObject({ quick: true, unsupported: [] });
  });
});
