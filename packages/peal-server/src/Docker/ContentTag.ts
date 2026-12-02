import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { sharedFolder, writeShared } from "./SharedFiles.ts";

/** Every file under `path` (or `path` itself), sorted, so the hash does not depend on the walk. */
const filesOf = (path: string): ReadonlyArray<string> =>
  statSync(path).isDirectory()
    ? readdirSync(path)
        .toSorted()
        .flatMap((name) => filesOf(join(path, name)))
    : [path];

/**
 * A tag for an image built from these files: the first 16 hex characters of
 * a hash of their paths and contents. A service given `name:tag` rolls over
 * when a file changes, and a deploy that changes none leaves it alone.
 *
 * A `Docker.Image` passed to a service as the resource would roll it by its
 * image id, but the service is then updated, its tasks restarted, on every
 * deploy; and a fixed tag (`latest`) never rolls it at all. The tag carries
 * the change instead.
 */
export const contentTag = (...paths: ReadonlyArray<string>): string => {
  const hash = createHash("sha256");
  for (const root of paths) {
    for (const file of filesOf(root)) {
      hash.update(relative(root, file));
      hash.update("\0");
      hash.update(readFileSync(file));
      hash.update("\0");
    }
  }
  return hash.digest("hex").slice(0, 16);
};

/**
 * The tag {@link contentTag} gives one file holding `text`: an image whose
 * Dockerfile TypeScript writes keeps the tag it had when the Dockerfile was
 * a file, and rolls nothing over for the move.
 */
export const textTag = (text: string): string =>
  createHash("sha256").update("").update("\0").update(text).update("\0").digest("hex").slice(0, 16);

/**
 * A folder of its own on the deploying machine holding `text` as its
 * `Dockerfile`, named after `name` and the text's tag: the context of an
 * image that copies nothing from it. Answers the Dockerfile's path.
 */
export const writtenDockerfile = (name: string, text: string): string => {
  const folder = join(tmpdir(), `peal-${name}-${textTag(text)}`);
  sharedFolder(folder);
  const path = join(folder, "Dockerfile");
  writeShared(path, text);
  return path;
};
