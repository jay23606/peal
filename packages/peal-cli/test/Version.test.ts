import { readFileSync } from "node:fs";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { version } from "../src/Version.ts";

// `peal --version` prints the version a release tags (`peal-cli-v<version>`),
// the one package.json holds.
it("is the version package.json holds", () => {
  const manifest = Schema.decodeSync(
    Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
  )(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

  expect(version).toBe(manifest.version);
  expect(version).not.toBe("0.0.0");
});
