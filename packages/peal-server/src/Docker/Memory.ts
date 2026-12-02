import { type AppSettings, type MemorySize, settingsOf } from "./Settings.ts";

/**
 * What each process of the App stack may hold, in MiB, on a server of 4 GB
 * (the sandbox's, shared with the uptime monitor, and the size a stage
 * whose server Peal does not know is given). Sized from the sandbox's
 * figures with sixteen models (2026-12-01: Tempo 592 and growing, each
 * runner about 250, Grafana and the Api about 227, Loki 128, Postgres 123,
 * the collector 94, Prometheus 91), so the stack, the uptime monitor
 * beside it and the system fit in 4 GB.
 */
const small = {
  postgres: 352,
  api: 384,
  /** Each runner; the pool runs two. */
  runner: 320,
  tempo: 384,
  loki: 192,
  prometheus: 192,
  grafana: 256,
  collector: 192,
  tunnel: 128,
  /** Caddy, in front of a self-hoster's stage (`proxy`). */
  proxy: 64,
  mailCatcher: 64,
  door: 32,
  /** The backups' scheduler (`Backups.ts`): a shell loop, and pgBackRest while a backup runs. */
  backups: 32,
  /** The web app's Next server. */
  web: 192,
  /** nginx serving the site and the docs as files. */
  site: 32,
  /** The docs server (the assistant), where a stage serves its docs so. */
  docsServer: 192,
  /** The blog's Astro server. */
  blog: 192,
} as const;

export type Budgeted = keyof typeof small;

/** A share of the server's memory for each process, in MiB. */
export type Budget = Readonly<Record<Budgeted, number>>;

/**
 * Production's, on its dedicated server of about 31 GiB, which carries real
 * load: the stack takes about 12 GiB, well under half, leaving the rest to
 * Docker, the system, the page cache Postgres reads through, and the old
 * stack's leftovers while it is retired. The web app's Next server ran out
 * of its 128 MiB heap under a sweep of about forty pages (2026-12-01) and
 * restarted: it gets 1024 (a heap of 682). The Api and each runner hold
 * the models and their caches, Tempo the traces of real traffic. The
 * collector keeps the sandbox's figure: its `memory_limiter`, in the
 * configuration both stages share, holds it at 150 MiB whatever its share.
 * Postgres's figure is accounting only: nothing bounds it yet, and its
 * buffers are Postgres's defaults.
 */
const large: Budget = {
  ...small,
  postgres: 4096,
  api: 1536,
  runner: 1024,
  tempo: 1024,
  loki: 512,
  prometheus: 512,
  grafana: 384,
  web: 1024,
  docsServer: 384,
  blog: 384,
};

/**
 * Each table, by the size the stage's settings name (`AppSettings.memory`).
 *
 * Alchemy's `Docker.Service` takes no memory limit yet (the App stack's
 * guide), so each process bounds itself: a Go program by `GOMEMLIMIT`
 * (its collector of garbage works harder as it nears it), Node by the size
 * of its heap (`--max-old-space-size`, the heap being about two thirds of
 * what a process holds), the collector by its `memory_limiter`, and a plain
 * container by Docker's own limit.
 */
export const memoryBudgets: Readonly<Record<MemorySize, Budget>> = { small, large };

/** The stage's table. */
export const budgetOf = (settings: AppSettings): Budget => memoryBudgets[settings.memory];

/** How many runners the pool runs (`Peal.ts`). */
export const runnerReplicas = 2;

/** Whether a stage runs a budgeted process: the ones its settings may leave out, else always. */
const runs = (settings: AppSettings, name: Budgeted): boolean => {
  switch (name) {
    case "proxy":
      return settings.proxy;
    case "tunnel":
      return settings.tunnel;
    case "mailCatcher":
      return settings.mailCatcher;
    case "door":
      return settings.operatorDoor;
    case "web":
      return settings.web;
    case "site":
      return settings.site || settings.docs === "static";
    case "docsServer":
      return settings.docs === "server";
    case "blog":
      return settings.blog;
    default:
      return true;
  }
};

/**
 * What a stage's processes may hold together, in MiB: the sandbox's by
 * default, the stage that shares a 4 GB server with the uptime monitor.
 */
export const stackBudget = (settings: AppSettings = settingsOf("sandbox")): number =>
  Object.entries(budgetOf(settings)).reduce(
    (sum, [name, mib]) =>
      runs(settings, name as Budgeted) ? sum + (name === "runner" ? mib * runnerReplicas : mib) : sum,
    0,
  );

/** A Go program's soft limit, a tenth under its budget for what Go keeps outside its heap. */
export const goMemoryLimit = (settings: AppSettings, service: Budgeted): Readonly<Record<string, string>> => ({
  GOMEMLIMIT: `${Math.floor(budgetOf(settings)[service] * 0.9)}MiB`,
});

/** The processes that run on Node. */
export type NodeProcess = "api" | "runner" | "web" | "docsServer" | "blog";

/** Node's heap, about two thirds of its budget: the rest is its code, buffers and native modules (sharp). */
export const nodeHeapMiB = (settings: AppSettings, service: NodeProcess): number =>
  Math.floor((budgetOf(settings)[service] * 2) / 3);

/** Node's options for a process, as `NODE_OPTIONS` takes them. */
export const nodeMemoryOptions = (settings: AppSettings, service: NodeProcess): string =>
  `--max-old-space-size=${nodeHeapMiB(settings, service)}`;

/** Docker's byte-suffix form of a budget, for a plain container's `memory`. */
export const dockerMemory = (settings: AppSettings, service: Budgeted): string => `${budgetOf(settings)[service]}m`;
