import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import { writtenDockerfile } from "peal-server/Docker/ContentTag";
import { ShippedImage } from "peal-server/Docker/ShippedImage";
import { blogDockerfile } from "../images/blog.ts";
import { docsDockerfile } from "../images/docs.ts";
import { staticDockerfile } from "../images/static.ts";
import { webDockerfile } from "../images/web.ts";

/**
 * The images a stage builds from the repository, each a Dockerfile's text
 * that TypeScript writes (`images/<name>.ts`): the web app's, the site's
 * and docs' static files on nginx, the docs' server, the blog's.
 */
export const repositoryDockerfiles = {
  web: webDockerfile,
  static: staticDockerfile,
  docs: docsDockerfile,
  blog: blogDockerfile,
} as const;

export type RepositoryImageName = keyof typeof repositoryDockerfiles;

/** The repository's root: the images build from it (`.dockerignore` there). */
export const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));

/** What every build from the root reads besides its Dockerfile's `COPY` lines: which files the context leaves out. */
const contextFiles = [".dockerignore"];

/**
 * The paths a Dockerfile copies from the build context: every source of
 * each `COPY` that does not copy from a stage or an image (`--from`), its
 * flags and its destination left out, a line continued with `\` read
 * whole. An `ADD`, or a `COPY` in JSON form, which this reading would get
 * wrong, is refused: an image of `images/` uses neither.
 */
export const copiedPaths = (dockerfile: string): ReadonlyArray<string> => {
  const instructions = dockerfile
    .replaceAll(/\\\r?\n/gu, " ")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const paths = new Set<string>();
  for (const instruction of instructions) {
    const [keyword = "", ...words] = instruction.split(/\s+/u);
    const upper = keyword.toUpperCase();
    if (upper === "ADD" || (upper === "COPY" && words[0]?.startsWith("[") === true)) {
      throw new Error(`An image's tag reads only plain COPY lines; refused: ${instruction}`);
    }
    if (upper === "COPY" && !words.some((word) => word.startsWith("--from="))) {
      const sources = words.filter((word) => !word.startsWith("--")).slice(0, -1);
      for (const source of sources) paths.add(source.replace(/\/+$/u, ""));
    }
  }
  return [...paths].toSorted();
};

/**
 * The paths among `paths` that differ from `HEAD` in the working tree:
 * changed, staged or new, as `git status` lists them (files Git ignores
 * left out).
 */
export const uncommittedPaths = (paths: ReadonlyArray<string>, root: string = repositoryRoot): ReadonlyArray<string> =>
  execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...paths], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(3));

/**
 * A tag for an image built from parts of the repository: a hash of the
 * committed trees of `paths` (Git's own hashes, `HEAD:<path>`) and of the
 * build arguments. A deploy of the same commit with the same settings
 * builds nothing; one that changes a file under `paths` builds again.
 */
export const treeTag = (
  paths: ReadonlyArray<string>,
  args: Readonly<Record<string, string>>,
  root: string = repositoryRoot,
): string => {
  const hash = createHash("sha256");
  for (const path of paths) {
    hash.update(execFileSync("git", ["rev-parse", `HEAD:${path}`], { cwd: root, encoding: "utf8" }).trim());
    hash.update("\0");
  }
  for (const [key, value] of Object.entries(args).toSorted(([a], [b]) => a.localeCompare(b))) {
    hash.update(`${key}=${value}\0`);
  }
  return hash.digest("hex").slice(0, 16);
};

/**
 * What an image of `images/<name>.ts` is built from: the module that
 * writes its Dockerfile, the context's `.dockerignore` and every path the
 * Dockerfile copies (the root's `package.json`, `bun.lock`, `patches` and
 * `tsconfig.base.json` among them), read from its `COPY` lines so the tag
 * follows the Dockerfile.
 */
export const imageSources = (name: RepositoryImageName): ReadonlyArray<string> => [
  `packages/peal-stacks/app/images/${name}.ts`,
  ...contextFiles,
  ...copiedPaths(repositoryDockerfiles[name]),
];

/**
 * An image of `images/<name>.ts`, built from the
 * repository's root with `args`, tagged by {@link treeTag} of what it is
 * built from ({@link imageSources}). Built on the deploying machine and
 * sent to a server's engine, never built on a server
 * (`peal-server/Docker/ShippedImage`): compiling the web app, the site, the
 * docs or the blog there takes the memory its running stack needs. Build
 * arguments are not secret: an image's history shows them.
 *
 * A server's stage deploys commits: the tag names `HEAD`'s trees, while
 * the build reads the working tree. A stage whose image sources hold
 * uncommitted changes is refused, rather than shipping them under a tag
 * that says otherwise, or not shipping them at all when the tag is one the
 * server already holds.
 */
export const RepositoryImage = (
  id: string,
  name: RepositoryImageName,
  args: Readonly<Record<string, string>> = {},
  // Arguments known only once the deploy runs (another stack's outputs):
  // given to the build, outside the tag.
  lateArgs: Readonly<Record<string, Output.Output<string>>> = {},
) =>
  Effect.gen(function* () {
    const sources = imageSources(name);
    const uncommitted = uncommittedPaths(sources);
    if (uncommitted.length > 0) {
      return yield* Effect.die(
        new Error(
          `The ${name} image builds from uncommitted changes (${uncommitted.join(", ")}): commit them, or set them aside, and deploy again.`,
        ),
      );
    }
    return yield* ShippedImage(id, {
      tag: treeTag(sources, args),
      build: {
        context: repositoryRoot,
        // Written outside the context, which is the repository's root.
        dockerfile: yield* Effect.sync(() => writtenDockerfile(`${name}-image`, repositoryDockerfiles[name])),
        args: { ...args, ...lateArgs },
      },
    });
  });
