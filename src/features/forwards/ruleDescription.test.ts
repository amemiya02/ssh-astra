import i18n from "i18next";
import { beforeAll, describe, expect, it } from "vitest";
import { startI18n } from "@/i18n";
import { emptyForwardForm, type ForwardFormValues } from "./forwardForm";
import { describeForwardRule } from "./ruleDescription";

beforeAll(() => startI18n());

const t = i18n.getFixedT("en");
const form = (values: Partial<ForwardFormValues> & Pick<ForwardFormValues, "type">): ForwardFormValues => ({
  ...emptyForwardForm(values.type),
  ...values,
});

describe("describeForwardRule", () => {
  it("says where a local forward's connections go", () => {
    const values = form({ type: "local", bindPort: "15432", targetHost: "db.internal", targetPort: "5432" });
    expect(describeForwardRule(values, t)).toBe(
      "Connections to localhost:15432 on this computer go through the Host to db.internal:5432. Only programs on this computer can connect.",
    );
  });

  it("says where a remote forward's connections go", () => {
    const values = form({ type: "remote", bindPort: "9000", targetHost: "127.0.0.1", targetPort: "3000" });
    expect(describeForwardRule(values, t)).toBe(
      "Connections to localhost:9000 on the Host come back through the Connection to 127.0.0.1:3000 on this computer. Only programs on the Host can connect.",
    );
  });

  it("describes the SOCKS and HTTP proxies", () => {
    expect(describeForwardRule(form({ type: "dynamic", bindPort: "1080" }), t)).toBe(
      "Programs set to use the SOCKS5 proxy localhost:1080 on this computer reach any address through the Host. Only programs on this computer can connect.",
    );
    expect(describeForwardRule(form({ type: "http", bindPort: "8080" }), t)).toBe(
      "Programs set to use the HTTP proxy localhost:8080 on this computer reach any address through the Host. Only programs on this computer can connect.",
    );
  });

  it("says who can connect, from the listen address", () => {
    const local = form({ type: "local", bindPort: "80", targetHost: "web", targetPort: "80" });
    expect(describeForwardRule({ ...local, bindAddress: "0.0.0.0" }, t)).toMatch(
      /Any device that can reach this computer can connect\.$/,
    );
    expect(describeForwardRule({ ...local, bindAddress: "192.168.1.5" }, t)).toBe(
      "Connections to 192.168.1.5:80 on this computer go through the Host to web:80. Devices that reach this computer at 192.168.1.5 can connect.",
    );
    const remote = form({ type: "remote", bindPort: "80", targetHost: "127.0.0.1", targetPort: "8000" });
    expect(describeForwardRule({ ...remote, bindAddress: "*" }, t)).toMatch(
      /Any device that can reach the Host can connect, if the Host's GatewayPorts setting allows it\.$/,
    );
    expect(describeForwardRule({ ...remote, bindAddress: "::1" }, t)).toMatch(
      /to \[::1\]:80 on the Host .* Only programs on the Host can connect\.$/,
    );
  });

  it("follows the input while it is incomplete", () => {
    expect(describeForwardRule(form({ type: "local" }), t)).toBe(
      "Connections to localhost:… on this computer go through the Host to …. Only programs on this computer can connect.",
    );
    expect(describeForwardRule(form({ type: "local", bindPort: "99999", targetHost: "db" }), t)).toMatch(
      /^Connections to localhost:… on this computer go through the Host to db:…\./,
    );
  });

  it("says who chooses an automatic port", () => {
    const local = form({ type: "local", autoPort: true, targetHost: "db", targetPort: "5432" });
    expect(describeForwardRule(local, t)).toBe(
      "Connections to localhost:auto on this computer go through the Host to db:5432. This computer chooses the port each time it starts. Only programs on this computer can connect.",
    );
    const remote = form({ type: "remote", bindPort: "0", targetHost: "127.0.0.1", targetPort: "3000" });
    expect(describeForwardRule(remote, t)).toBe(
      "Connections to localhost:auto on the Host come back through the Connection to 127.0.0.1:3000 on this computer. The Host chooses the port each time it starts. Only programs on the Host can connect.",
    );
    expect(describeForwardRule(remote, i18n.getFixedT("zh"))).toBe(
      "连接 Host 上 localhost:自动 的程序会经由这个连接连回本机的 127.0.0.1:3000。端口由 Host 在每次启动时选定。只有 Host 上的程序能连接。",
    );
    expect(describeForwardRule(remote, i18n.getFixedT("zh-Hant"))).toBe(
      "連線至 Host 上 localhost:自動 的程式會經由這個連線連回本機的 127.0.0.1:3000。連接埠由 Host 在每次啟動時選定。只有 Host 上的程式能連線。",
    );
  });

  it("shows stand-in addresses in privacy mode", () => {
    const values = form({ type: "local", bindPort: "15432", targetHost: "10.1.2.3", targetPort: "5432" });
    const text = describeForwardRule(values, t, true);
    expect(text).not.toContain("10.1.2.3");
    expect(text).toContain("localhost:15432");
  });

  it("speaks every interface language", () => {
    const values = form({ type: "remote", bindPort: "9000", targetHost: "127.0.0.1", targetPort: "3000" });
    expect(describeForwardRule(values, i18n.getFixedT("zh"))).toBe(
      "连接 Host 上 localhost:9000 的程序会经由这个连接连回本机的 127.0.0.1:3000。只有 Host 上的程序能连接。",
    );
    expect(describeForwardRule(values, i18n.getFixedT("zh-Hant"))).toBe(
      "連線至 Host 上 localhost:9000 的程式會經由這個連線連回本機的 127.0.0.1:3000。只有 Host 上的程式能連線。",
    );
  });
});
