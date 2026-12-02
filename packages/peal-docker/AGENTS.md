# The development stack

Running the development stack is in the root [`AGENTS.md`](../../AGENTS.md),
under Development stack. The images a stage runs are the App stack's
(`packages/peal-stacks/app/AGENTS.md`, Images); Peal's telemetry and alerts
are the Telemetry stack's, at Axiom.

## Compose file

- In `packages/peal-docker/compose.yaml`, pin every image to an exact
  version, publish ports on 127.0.0.1 only, give every service a health
  check, and use synthetic credentials.
  `packages/peal-docker/test/compose.test.ts` enforces these rules.
- Mount no image (`type: image`): Docker mounts the image when it creates
  the container and not again after its daemon restarts (a reboot, an engine
  upgrade), so the container restarts on an empty folder.
- Self-hosters have no Compose file: they deploy the App stack
  (`PEAL_STAGE_KIND=self-host`).
- Keep `MP_SMTP_DISABLE_RDNS` on Mailpit, in compose and CI: its reverse DNS
  lookup otherwise stalls each SMTP greeting for about 10 seconds, and the
  email tests time out.
