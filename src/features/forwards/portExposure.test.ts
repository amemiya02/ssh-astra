import { expect, it } from "vitest";
import type { ListeningPort } from "@/lib/ipc/forwards";
import { exposedDataService, listensEverywhere } from "./portExposure";

const port = (number: number, addresses: string[], processes: string[] = []): ListeningPort =>
  ({ port: number, addresses, processes, target: "127.0.0.1" });

it("knows the addresses that mean every address of the server", () => {
  for (const wildcard of ["0.0.0.0", "::", "*", "0:0:0:0:0:0:0:0"]) expect(listensEverywhere([wildcard]), wildcard).toBe(true);
  expect(listensEverywhere(["127.0.0.1", "0.0.0.0"])).toBe(true);
  for (const address of ["127.0.0.1", "::1", "10.0.0.5", "fe80::1"]) expect(listensEverywhere([address]), address).toBe(false);
});

it.each([
  [3306, "MySQL"],
  [5432, "PostgreSQL"],
  [6379, "Redis"],
  [27017, "MongoDB"],
  [9200, "Elasticsearch"],
  [11211, "Memcached"],
  [1433, "SQL Server"],
  [1521, "Oracle Database"],
  [5984, "CouchDB"],
  [9042, "Cassandra"],
  [8123, "ClickHouse"],
  [8086, "InfluxDB"],
  [2379, "etcd"],
  [7687, "Neo4j"],
])("warns about port %i (%s) listening on every address", (number, name) => {
  expect(exposedDataService(port(number, ["0.0.0.0"]))).toBe(name);
  expect(exposedDataService(port(number, ["::"]))).toBe(name);
});

it("does not warn about a database that listens only on a loopback or one interface", () => {
  expect(exposedDataService(port(5432, ["127.0.0.1", "::1"]))).toBeUndefined();
  expect(exposedDataService(port(3306, ["10.0.0.5"]))).toBeUndefined();
});

it("does not warn about other services listening on every address", () => {
  expect(exposedDataService(port(22, ["0.0.0.0"], ["sshd"]))).toBeUndefined();
  expect(exposedDataService(port(443, ["::"], ["nginx"]))).toBeUndefined();
});

it("knows a database on another port by its program", () => {
  expect(exposedDataService(port(15432, ["0.0.0.0"], ["postgres"]))).toBe("PostgreSQL");
  expect(exposedDataService(port(3307, ["*"], ["mariadbd"]))).toBe("MySQL");
  expect(exposedDataService(port(6380, ["::"], ["redis-server"]))).toBe("Redis");
  expect(exposedDataService(port(9000, ["0.0.0.0"], ["clickhouse-server"]))).toBe("ClickHouse");
  expect(exposedDataService(port(15432, ["127.0.0.1"], ["postgres"]))).toBeUndefined();
});
