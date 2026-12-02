// The rules the images the stack builds keep, checked without Docker: base
// images pinned by digest, the workspace's Bun and CI's Node, the patches
// with the lockfile, and, for those built from the repository's sources, a
// user without privileges.
import { readFileSync } from "node:fs";
import path from "node:path";

import { postgresDockerfile } from "peal-server/Docker/images/postgres";
import { runtimeDockerfile } from "peal-server/Docker/images/runtime";
import { describe, expect, it } from "vitest";

import { cloudflaredDockerfile } from "../images/cloudflared.ts";
import { repositoryDockerfiles } from "../src/RepositoryImage.ts";

const read = (...segments: readonly string[]): string =>
  readFileSync(path.join(import.meta.dirname, "..", "..", "..", "..", ...segments), "utf-8");

// A tag for reading, then the digest that fixes the bytes.
const isPinnedByDigest = (image: string): boolean =>
  /^[^@\s]+:[^@\s]+@sha256:[\da-f]{64}$/u.test(image);


const bunVersion = read(".bun-version").trim();

// The Node version CI runs, which builds and runs the web app: every job
// sets it up through the workspace's setup action.
const nodeVersion =
  /node-version: (?<version>\S+)/u.exec(
    read(".github", "actions", "setup", "action.yml")
  )?.groups?.["version"] ?? "";

// Every image the stack builds, by the name of its module.
const images: Readonly<Record<string, string>> = {
  ...repositoryDockerfiles,
  cloudflared: cloudflaredDockerfile,
  postgres: postgresDockerfile,
  runtime: runtimeDockerfile,
};

const dockerfiles = Object.keys(images);

const dockerfileOf = (name: string): string => images[name] ?? "";

const instructionsOf =
  (dockerfile: string) =>
  (keyword: string): string[] =>
    dockerfile
      .split("\n")
      .filter((line) => line.startsWith(`${keyword} `))
      .map((line) => line.slice(keyword.length + 1).trim());

const basesOf = (file: string): string[] =>
  instructionsOf(dockerfileOf(file))("FROM").map(
    (from) => from.split(" ").at(0) ?? ""
  );

describe.each(dockerfiles)("%s", (file) => {
  const dockerfile = dockerfileOf(file);
  const instructions = instructionsOf(dockerfile);
  const bases = basesOf(file);

  it("pins its base images by digest", () => {
    expect(bases.length).toBeGreaterThan(0);

    expect(bases.filter((base) => !isPinnedByDigest(base))).toStrictEqual([]);
  });

  // COPY --from=<image> brings files from an image, as FROM does.
  it("pins the images it copies from by digest", () => {
    const stages = new Set(
      instructions("FROM").flatMap((from) => {
        const alias = / AS (?<alias>\S+)$/iu.exec(from)?.groups?.["alias"];

        return alias === undefined ? [] : [alias];
      })
    );

    const copied = instructions("COPY").flatMap((copy) => {
      const source = /--from=(?<source>\S+)/u.exec(copy)?.groups?.["source"];

      return source === undefined || stages.has(source) ? [] : [source];
    });

    expect(copied.filter((image) => !isPinnedByDigest(image))).toStrictEqual(
      []
    );
  });

  it("pins its BuildKit frontend by digest", () => {
    const syntax = dockerfile.split("\n").at(0) ?? "";

    expect(syntax.replace("# syntax=", "")).toSatisfy(isPinnedByDigest);
  });

  it("uses the workspace's Bun and CI's Node", () => {
    const runtimes = bases.filter((base) => /^(?:oven\/bun|node):/u.test(base));

    expect(
      runtimes.filter(
        (base) =>
          !base.startsWith(`oven/bun:${bunVersion}-`) &&
          !base.startsWith(`node:${nodeVersion}-`)
      )
    ).toStrictEqual([]);
  });
});

// Bun refuses to install a lockfile whose patches it cannot read, whatever
// workspace it installs.
describe("the images that install the workspace", () => {
  it.each(dockerfiles)("%s copies the patches with the lockfile", (file) => {
    const copies = instructionsOf(dockerfileOf(file))("COPY");

    expect(copies.filter((copy) => copy === "patches patches")).toHaveLength(
      copies.filter((copy) => copy === "package.json bun.lock ./").length
    );
  });
});

// The images built from the repository's sources. Postgres's entrypoint
// starts as root and drops to the postgres user itself; the connector's
// base image runs as its own user; the runtime is the server's processes'
// base.
describe.each(Object.keys(repositoryDockerfiles))(
  "%s",
  (file) => {
    it("runs as a user without privileges", () => {
      const user = instructionsOf(dockerfileOf(file))("USER").at(-1);

      expect(user).toBeDefined();

      expect(["root", "0"]).not.toContain(user);
    });
  }
);

describe("the web image", () => {
  // The standalone server leaves .next/static out.
  it("copies Next's static files beside the server", () => {
    expect(
      instructionsOf(dockerfileOf("web"))("COPY").some((copy) =>
        copy.endsWith(" packages/peal-web/.next/static")
      )
    ).toBeTruthy();
  });
});

describe("the docs image", () => {
  // The rate limit counts readers by the address serve.ts puts in
  // X-Forwarded-For, from the header the edge sets.
  it("loads serve.ts, which sets the reader's address, before the docs", () => {
    expect(instructionsOf(dockerfileOf("docs"))("CMD")).toStrictEqual([
      '["node", "--import", "./packages/peal-docs/serve.ts", "packages/peal-docs/dist/server/entry.mjs"]',
    ]);
  });
});
