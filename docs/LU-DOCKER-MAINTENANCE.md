# LU container data maintenance

The `lu-maintenance` Compose service exposes the existing LU migration/backup backend
to the standard `evejs-data` volume. It does not replace images or create a second
migration system. Packaging, command restrictions and volume mappings have automated
tests. An actual Docker image build and container gameplay/upgrade acceptance remain
required before declaring the container deployment release-tested.

## Existing worlds

Keep the prior image tag and a separate verified backup before upgrading. `EVEJS_IMAGE`
selects the same image for every service (default `evejs-local`); retain immutable old
tags rather than overwriting your only rollback image. Build from
the intended release checkout, using that checkout's `config/version.json`. Stop all
containers/processes using these volumes, including seed tools, before data changes.
Do not use `down -v`: it deletes persistent volumes.

```sh
docker compose stop server market
docker compose build init
docker compose --profile tools run --rm --no-deps lu-maintenance check --json
docker compose --profile tools run --rm --no-deps lu-maintenance migrate --yes --json
docker compose up -d market server
docker compose --profile tools run --rm --no-deps lu-maintenance status --json
docker compose --profile tools run --rm --no-deps lu-maintenance confirm --json
```

Run `migrate` before `maintenance upgrade-save` and `maintenance refresh-static-data`; both refuse a
world that still waits for it. If the start then says that the static game data is out of date, run
`docker compose run --rm --no-deps maintenance refresh-static-data --force` and start again.

Confirmation needs the real new server's completed LU boot, durable post-boot witness
and listener readiness. It refuses early/manual confirmation. The rollback backup
stays pinned until these checks pass. Unsupported population/gameplay contracts still
refuse; the container view does not invent a migration or rebuild the NPC world.

If the operation is interrupted, keep the same target image/configuration and volumes:

```sh
docker compose stop server market
docker compose --profile tools run --rm --no-deps lu-maintenance recover --json
```

Normal entrypoints, including initialization and old maintenance/seed tools, refuse
while LU's update journal exists. Recovery alone uses the separate maintenance
entrypoint. Inspect the recovery result before restarting. `recover` restores an
interrupted operation's data checkpoint; it is not rollback of an already committed
upgrade to an older image.

The maintenance helper holds a kernel lock in the shared backup volume. A later
helper can take over an interrupted run once that lock is released, even when the
previous container's process ID and hostname no longer exist. Restore stages
and swaps each file beside its destination so separate volume and bind mounts
can use the same journal and recover together.

`backup`, `list`, `verify [backup-name]` and `restore <backup-name> --yes` are also available.
Finish or undo a migration awaiting confirmation before restoring an ordinary backup. The wrapper fixes the
installation root, clears the two external-root environment variables and rejects
`--install`. `check` is a migration dry run. Native `update`, `install`, `undo-update`,
`build-market`, external/absolute restore paths, and arbitrary process execution are refused.
Changing code inside a disposable helper container cannot roll back the runtime
image. Restore verifies the payload and normally refuses a different program version;
the wrapper provides no program-mismatch bypass. It creates a safety backup first.

For a manual backup made by the retained older helper, while every writer is stopped,
select that exact older image tag and its matching release checkout/configuration:

```sh
EVEJS_IMAGE=lu-retained-old docker compose --profile tools run --rm --no-deps lu-maintenance verify BACKUP_NAME
EVEJS_IMAGE=lu-retained-old docker compose --profile tools run --rm --no-deps lu-maintenance restore BACKUP_NAME --yes
EVEJS_IMAGE=lu-retained-old docker compose up -d market server
```

To undo a committed migration, use the **target helper** that made the automatic backup.
It restores the checkpoint and closes the pending upgrade. Later progress is retained
in the safety backup.

```sh
docker compose --profile tools run --rm --no-deps lu-maintenance undo-migration --backup BACKUP_NAME --yes --json
```

Keep writers stopped during any subsequent switch to the retained image and
configuration that understand the restored data. Images predating this maintenance
capability need a separately authored offline adoption procedure.

## Fresh worlds

Follow the existing explicit fresh-data setup: `init` generates reference data, then
choose a market seed preset through `market-tools` only for the new empty market.
Starting the server initializes the missing world through LU's fenced fresh-world
baseline helper before NPC genesis. Existing/partially created worlds do not take
that fresh path; run `check`/`migrate` if the guard asks. Never reseed an existing
market or use the sovereignty reset as an upgrade step.

## Persistent layout and image proof

| Data | Runtime view | LU maintenance view |
|---|---|---|
| `evejs-data` | `/var/lib/evejs` and `/app/_local` | the same two mounts |
| World database | `/app/_local/gameStore/gamestore.sqlite` | the identical pathname |
| Market database | `/var/lib/evejs/market/market.sqlite` | `/app/_local/market/market.sqlite` |
| `evejs-lu-backups` | `/app/_backup`, `/var/lib/evejs/_backup` | identical mounts |
| `evejs-logs` | `/var/lib/evejs/logs` | `/app/_local/logs` |

Bind mounts are not symlinks: `realpath` does not unify their aliases. Runtime Node
and maintenance deliberately use the exact same world pathname for readiness.
The market's database ancestors and Node's install root see the same durable journal.
Never mount the backup volume below `/app/_local/_backup`: it would enter its own
inventory. A non-empty or redirected existing directory at that path is refused;
preserve its contents and correct the mounts rather than deleting it blindly.

The helper mirrors the server's config, alliance logo and certificate mounts. These
are writable in maintenance for atomic recovery; the runtime's legacy certificate
sources remain read-only. No host market TOML is rewritten: the image carries an
ordinary native inventory TOML pointing to the same market through `/app/_local`.

The Rust build stage reuses the same Node.js binary as the final image to run LU's
`buildNativeMarket('/app')` Cargo build. Its native binary and source/binary receipt
are copied to the same final paths, owned by `node`. A final check runs as `node`
and rejects mismatched sources, binary hashes, version identity or capability.
`/usr/local/bin/market-server` links to that one verified native artifact.

Because `./config` overlays image configuration, a frozen image identity outside that
mount records `version.json` and the explicit presence/absence of `lu-version.json`.
Both entrypoints refuse if host metadata hides or differs from the built image.
Use the matching release checkout/configuration or rebuild the image from it; never
edit version stamps to force saved-world compatibility. Other host settings remain
under operator control. The shared backup volume is initialized with `node` ownership.

This profile supports the standard named-volume layout. Custom/external stores,
symlinks, extra unmounted host data, and alternate launchers need an explicit complete
storage mapping. Container image rollback and live Linux gameplay are not established
by the packaging/layout tests.
