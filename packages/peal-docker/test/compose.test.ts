// The rules the development stack keeps, checked without Docker: ports on
// 127.0.0.1 only, exact image versions, no image mounts, a health check on
// every service.
import { readFileSync } from "node:fs";
import path from "node:path";

import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (...segments: readonly string[]): string =>
  readFileSync(path.join(import.meta.dirname, ...segments), "utf-8");

// Short volume syntax is a string; the long syntax, image mounts included, is
// an object.
const Mount = Schema.Struct({ source: Schema.String, type: Schema.String });

const isMount = Schema.is(Mount);

const Volume = Schema.Union([Schema.String, Mount]);

const ServiceSchema = Schema.Struct({
  build: Schema.optionalKey(
    Schema.Struct({
      args: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      dockerfile: Schema.String,
    })
  ),
  command: Schema.optionalKey(Schema.Array(Schema.String)),
  depends_on: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ condition: Schema.String }))
  ),
  // `NAME:` with no value passes NAME through from Compose's environment.
  environment: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NullOr(Schema.String))
  ),
  healthcheck: Schema.optionalKey(
    Schema.Struct({ test: Schema.NonEmptyArray(Schema.String) })
  ),
  image: Schema.String,
  network_mode: Schema.optionalKey(Schema.String),
  networks: Schema.optionalKey(Schema.Array(Schema.String)),
  profiles: Schema.optionalKey(Schema.Array(Schema.String)),
  ports: Schema.optionalKey(Schema.Array(Schema.String)),
  read_only: Schema.optionalKey(Schema.Boolean),
  restart: Schema.optionalKey(Schema.String),
  security_opt: Schema.optionalKey(Schema.Array(Schema.String)),
  shm_size: Schema.optionalKey(Schema.String),
  stop_grace_period: Schema.optionalKey(Schema.String),
  volumes: Schema.optionalKey(Schema.Array(Volume)),
});

type Service = typeof ServiceSchema.Type;

const Compose = Schema.Struct({
  networks: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ internal: Schema.optionalKey(Schema.Boolean) })
    )
  ),
  services: Schema.Record(Schema.String, ServiceSchema),
});

const composeOf = (file: string) =>
  Schema.decodeUnknownSync(Compose)(
    // Merge keys share settings between services.
    parse(read("..", file), { merge: true })
  );

const servicesOf = (file: string): [string, Service][] =>
  Object.entries(composeOf(file).services);

const development = servicesOf("compose.yaml");

// An exact version: a tag with a digit in it, never a moving name like latest.
const isPinned = (image: string): boolean => {
  const tag = image.split("@").at(0)?.split(":").at(1) ?? "";

  return /\d/u.test(tag) && !tag.startsWith("latest");
};

// Docker mounts an image's files when it creates the container, and not
// again when the daemon restarts: the container then restarts on an empty
// folder (Engine 29.9, both architectures).
const mountedImages = (service: Service): string[] =>
  (service.volumes ?? [])
    .filter(isMount)
    .filter((mount) => mount.type === "image")
    .map((mount) => mount.source);

const publicPorts = (service: Service): string[] =>
  (service.ports ?? []).filter((port) => !port.startsWith("127.0.0.1:"));

const healthTest = (service: Service): string | undefined =>
  service.healthcheck?.test.at(0);

describe("compose.yaml", () => {
  it("defines services", () => {
    expect(development.length).toBeGreaterThan(0);
  });

  it.each(development)("%s pins an exact image version", (_name, service) => {
    expect(service.image).toSatisfy(isPinned);
  });

  it.each(development)("%s mounts no image", (_name, service) => {
    expect(mountedImages(service)).toStrictEqual([]);
  });

  it.each(development)(
    "%s publishes ports on 127.0.0.1 only",
    (_name, service) => {
      expect(publicPorts(service)).toStrictEqual([]);
    }
  );

  it.each(development)("%s has a health check", (_name, service) => {
    expect(healthTest(service)).toMatch(/^CMD(?:-SHELL)?$/u);
  });

  // Several runs of the server's tests share it, each holding up to about
  // 80 connections: past the limit, Postgres refuses the next.
  it("lets Postgres hold the connections of several test runs", () => {
    const postgres = development.find(([name]) => name === "postgres")?.[1];

    expect(postgres?.command).toStrictEqual([
      "postgres",
      "-c",
      "max_connections=400",
    ]);
  });
});
