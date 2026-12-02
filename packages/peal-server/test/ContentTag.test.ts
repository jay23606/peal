// An image whose Dockerfile TypeScript writes keeps the tag it had when the
// Dockerfile was a file: Postgres's service rolls over on a new tag, which
// restarts the database.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { contentTag, textTag, writtenDockerfile } from "../src/Docker/ContentTag.ts";
import { postgresDockerfile } from "../src/Docker/images/postgres.ts";

describe("a Dockerfile written by TypeScript", () => {
  const folder = mkdtempSync(join(tmpdir(), "peal-content-tag-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("is tagged as one file holding its text", () => {
    const file = join(folder, "postgres.Dockerfile");
    writeFileSync(file, postgresDockerfile);
    expect(textTag(postgresDockerfile)).toBe(contentTag(file));
  });

  it("is written alone in a folder named after its tag", () => {
    const path = writtenDockerfile("postgres", postgresDockerfile);
    expect(readFileSync(path, "utf8")).toBe(postgresDockerfile);
    expect(dirname(path)).toContain(textTag(postgresDockerfile));
  });
});
