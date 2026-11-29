import { describe, expect, it } from "vitest";
import type { PortForward } from "@/lib/ipc/forwards";
import { describeForward, emptyForwardForm, forwardFormFrom, parseForwardForm } from "./forwardForm";

const local: PortForward = {
  id: "f1",
  label: "postgres",
  autoStart: false,
  type: "local",
  bindAddress: "127.0.0.1",
  bindPort: 15432,
  remoteHost: "db.internal",
  remotePort: 5432,
};
const remote: PortForward = {
  id: "f2",
  label: "dev server",
  autoStart: true,
  type: "remote",
  bindAddress: "localhost",
  bindPort: 9000,
  localHost: "127.0.0.1",
  localPort: 3000,
};
const dynamic: PortForward = {
  id: "f3",
  label: "",
  autoStart: false,
  type: "dynamic",
  bindAddress: "127.0.0.1",
  bindPort: 1080,
};

describe("parseForwardForm", () => {
  it("turns the fields into a local forward draft", () => {
    const result = parseForwardForm({
      ...emptyForwardForm("local"),
      label: " postgres ",
      bindPort: "15432",
      targetHost: " db.internal ",
      targetPort: "5432",
    });
    expect(result).toEqual({
      ok: true,
      draft: {
        label: "postgres",
        autoStart: false,
        type: "local",
        bindAddress: "127.0.0.1",
        bindPort: 15432,
        remoteHost: "db.internal",
        remotePort: 5432,
      },
    });
  });

  it("turns the fields into a remote forward draft that listens on the server's loopback by default", () => {
    const result = parseForwardForm({
      ...emptyForwardForm("remote"),
      bindPort: "9000",
      targetHost: "127.0.0.1",
      targetPort: "3000",
      autoStart: true,
    });
    expect(result).toEqual({
      ok: true,
      draft: {
        label: "",
        autoStart: true,
        type: "remote",
        bindAddress: "localhost",
        bindPort: 9000,
        localHost: "127.0.0.1",
        localPort: 3000,
      },
    });
  });

  it("turns the fields into a dynamic forward draft, ignoring any target", () => {
    const result = parseForwardForm({ ...emptyForwardForm("dynamic"), bindPort: "1080", targetHost: "x" });
    expect(result).toEqual({
      ok: true,
      draft: { label: "", autoStart: false, type: "dynamic", bindAddress: "127.0.0.1", bindPort: 1080 },
    });
  });

  it("turns the fields into an HTTP forward draft with a default loopback bind", () => {
    const result = parseForwardForm({
      ...emptyForwardForm("http"), bindPort: "8080", targetHost: "old-target", targetPort: "80", autoStart: true,
    });
    expect(result).toEqual({
      ok: true,
      draft: { label: "", autoStart: true, type: "http", bindAddress: "127.0.0.1", bindPort: 8080 },
    });
  });

  it("names each missing or invalid field", () => {
    expect(parseForwardForm(emptyForwardForm("local"))).toEqual({
      ok: false,
      errors: { bindPort: "listenPort", targetHost: "required", targetPort: "port" },
    });
    expect(
      parseForwardForm({ ...emptyForwardForm("remote"), bindPort: "70000", targetHost: "web", targetPort: "0" }),
    ).toEqual({ ok: false, errors: { bindPort: "listenPort", targetPort: "port" } });
    expect(parseForwardForm({ ...emptyForwardForm("dynamic"), bindPort: "80a" })).toEqual({
      ok: false,
      errors: { bindPort: "listenPort" },
    });
  });

  it("saves an automatic listening port as port 0, chosen or typed", () => {
    const chosen = parseForwardForm({ ...emptyForwardForm("http"), bindPort: "8080", autoPort: true });
    expect(chosen).toEqual({
      ok: true,
      draft: { label: "", autoStart: false, type: "http", bindAddress: "127.0.0.1", bindPort: 0 },
    });
    const typed = parseForwardForm({ ...emptyForwardForm("remote"), bindPort: "0", targetHost: "127.0.0.1", targetPort: "3000" });
    expect(typed.ok && typed.draft.bindPort).toBe(0);
  });

  it("opens a rule on port 0 with Automatic chosen", () => {
    const automatic = { ...local, bindPort: 0 };
    expect(forwardFormFrom(automatic)).toMatchObject({ bindPort: "", autoPort: true });
    expect(forwardFormFrom(local)).toMatchObject({ bindPort: "15432", autoPort: false });
  });

  it("saves on demand for a rule listening here, never for a remote forward", () => {
    const values = { ...forwardFormFrom(local), onDemand: true };
    expect(values.onDemand).toBe(true);
    const parsed = parseForwardForm(values);
    expect(parsed.ok && parsed.draft.onDemand).toBe(true);
    const plain = parseForwardForm(forwardFormFrom(local));
    expect(plain.ok && "onDemand" in plain.draft).toBe(false);
    const remoteParsed = parseForwardForm({ ...forwardFormFrom(remote), onDemand: true });
    expect(remoteParsed.ok && "onDemand" in remoteParsed.draft).toBe(false);
    expect(forwardFormFrom({ ...dynamic, onDemand: true }).onDemand).toBe(true);
    expect(emptyForwardForm("local").onDemand).toBe(false);
  });

  it("round-trips saved rules of every kind through the form", () => {
    for (const rule of [local, remote, dynamic, { ...dynamic, bindPort: 0 }, { ...local, onDemand: true }]) {
      const draft: Partial<PortForward> = { ...rule };
      delete draft.id;
      expect(parseForwardForm(forwardFormFrom(rule))).toEqual({ ok: true, draft });
    }
  });
});

describe("describeForward", () => {
  it("shows where a local forward listens and where it goes", () => {
    expect(describeForward(local)).toEqual({ from: "localhost:15432", to: "db.internal:5432" });
    expect(describeForward({ ...local, bindAddress: "0.0.0.0" }).from).toBe("0.0.0.0:15432");
    expect(describeForward({ ...local, remoteHost: "::1" }).to).toBe("[::1]:5432");
  });

  it("shows a remote forward's port on the server and its target here", () => {
    expect(describeForward(remote)).toEqual({ from: "localhost:9000", to: "127.0.0.1:3000" });
  });

  it("shows only where a dynamic forward listens", () => {
    expect(describeForward(dynamic)).toEqual({ from: "localhost:1080", to: null });
  });

  it("shows the port it is given in place of the rule's own", () => {
    expect(describeForward({ ...local, bindPort: 0 }, false, "auto").from).toBe("localhost:auto");
    expect(describeForward({ ...local, bindPort: 0 }, false, 50123).from).toBe("localhost:50123");
  });
});
