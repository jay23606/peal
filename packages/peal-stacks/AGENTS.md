# Stacks

Peal's stacks: what runs Peal's own instance, one Nx project per folder,
each with its own guide. Alchemy projects, one package per stack or
tool, have replaced the Pulumi and Ansible projects; the root [`MIGRATION.md`](../../MIGRATION.md) says what replaces what.
Read the guide of the project a change touches:

- [`app/AGENTS.md`](app/AGENTS.md) (`peal-stacks-app`): the App stack,
  Peal's server on Docker with its Postgres, the cluster's runners and the
  collector that sends its telemetry to Axiom, on a developer's machine or
  on one of Peal's servers.
- [`cli-image/AGENTS.md`](cli-image/AGENTS.md) (`peal-stacks-cli-image`):
  the command line's container image on GHCR, built from each release's
  own executables and pushed by the release workflow, with a state local
  to that run.
- [`account/AGENTS.md`](account/AGENTS.md) (`peal-stacks-account`): what
  Peal's Cloudflare account holds once: the zones, Access policies and
  Email Routing. Applied (stage `peal`, Alchemy profile `peal`): Alchemy's
  state owns what Pulumi made.
- [`environment/AGENTS.md`](environment/AGENTS.md)
  (`peal-stacks-environment`): what each environment, sandbox and
  production, has at Cloudflare: the tunnel, Access applications and R2
  buckets. Applied (stages `sandbox` and `production`, profile `peal`).
- [`github/AGENTS.md`](github/AGENTS.md) (`peal-stacks-github`):
  what Peal's GitHub organisation holds besides the main repository's
  code: the Homebrew tap (`peal-social/homebrew-tap`, with the Scoop
  bucket), its branch rule, and the repository variables the release
  workflow reads. Applied (stage `peal`, profile `peal`). GitHub is a
  stack of its own, not part of the Account stack, which holds what the
  Cloudflare account shares: one provider per stack, as each stack's
  state and credentials follow its provider.
- [`servers/AGENTS.md`](servers/AGENTS.md) (`peal-stacks-servers`): Peal's
  two servers: the sandbox's Hetzner Cloud server, declared with its first
  boot, SSH key and firewall; production's dedicated server, looked up by
  host name, with its tags and reverse DNS, and its system configured over
  SSH from the baseline the sandbox's first boot shares.
- [`uptime/AGENTS.md`](uptime/AGENTS.md) (`peal-stacks-uptime`): the uptime
  monitor and the public status page, on the sandbox's server, watching
  production and the sandbox from outside.
- [`telemetry/AGENTS.md`](telemetry/AGENTS.md) (`peal-stacks-telemetry`):
  what Peal holds at Axiom, per stage: the datasets, the ingest token,
  which the App stage of the same kind reads, the notifiers and the
  monitors. Stages `sandbox` and `production`, profile `peal`, each with
  its own deploy token (`<stage>.pass.env`), on Axiom Cloud's paid plan.
- [`providers/AGENTS.md`](providers/AGENTS.md) (`peal-stacks-providers`):
  Peal's own Alchemy providers for PostHog and Resend, over the
  `@distilled.cloud` SDKs.
- [`pulumi/AGENTS.md`](pulumi/AGENTS.md) (`peal-stacks-pulumi`): frozen.
  The Account and Environment stacks adopted everything it made: never run
  `pulumi up` again, or the two owners undo each other. Its stacks stay
  until the owner retires them.

A new stack or tool gets a folder and an Nx project of its own
(`peal-stacks-<name>`), not a subfolder of another project.

A secret a stack makes stays in its encrypted state, with a copy in the
owner's Proton Pass vault where losing the state would lose data (`App
stack · <stage>`, `app/scripts/keep-secrets.ts`). A credential an outside
service issues lives in Proton Pass alone, and reaches a deploy through
the stack's `*.pass.env` references (`pass-cli run --env-file …`), into
alchemy's environment and nowhere else: never a file, GitHub or a chat.
Production's deploy reads every setting that way
(`app/production.pass.env`, `app/scripts/production.sh`).
