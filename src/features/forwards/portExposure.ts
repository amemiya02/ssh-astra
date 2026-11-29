import type { ListeningPort } from "@/lib/ipc/forwards";

/**
 * Databases and other data stores that are seldom meant to be reached from outside the server:
 * their usual ports and program names. One listening on every address is worth a warning.
 */
export const dataServices: readonly { name: string; ports: readonly number[]; programs: readonly string[] }[] = [
  { name: "MySQL", ports: [3306, 33060], programs: ["mysqld", "mariadbd"] },
  { name: "PostgreSQL", ports: [5432], programs: ["postgres", "postmaster"] },
  { name: "Redis", ports: [6379], programs: ["redis-server", "valkey-server"] },
  { name: "MongoDB", ports: [27017, 27018, 27019], programs: ["mongod", "mongos"] },
  { name: "Elasticsearch", ports: [9200, 9300], programs: [] },
  { name: "Memcached", ports: [11211], programs: ["memcached"] },
  { name: "SQL Server", ports: [1433], programs: ["sqlservr"] },
  { name: "Oracle Database", ports: [1521], programs: ["tnslsnr"] },
  { name: "CouchDB", ports: [5984], programs: [] },
  { name: "Cassandra", ports: [9042], programs: [] },
  { name: "ClickHouse", ports: [8123], programs: ["clickhouse-server", "clickhouse"] },
  { name: "InfluxDB", ports: [8086], programs: ["influxd"] },
  { name: "etcd", ports: [2379], programs: ["etcd"] },
  { name: "Neo4j", ports: [7474, 7687], programs: [] },
];

/** Whether one of `addresses` is a wildcard: the port listens on every address of the server. */
export function listensEverywhere(addresses: readonly string[]): boolean {
  // `::` and `0:0:0:0:0:0:0:0` are the IPv6 unspecified address.
  return addresses.some((address) => address === "*" || address === "0.0.0.0" || (/^[0:]+$/.test(address) && address.includes(":")));
}

/**
 * The data service a listening port belongs to when it listens on every address of the server
 * (by its program, else its port), so a forward to it may not be the only way in; else undefined.
 */
export function exposedDataService(port: ListeningPort): string | undefined {
  if (!listensEverywhere(port.addresses)) return undefined;
  const byProgram = dataServices.find((service) => port.processes.some((name) => service.programs.includes(name)));
  return (byProgram ?? dataServices.find((service) => service.ports.includes(port.port)))?.name;
}
