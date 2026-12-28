# Reproduce a missed shutdown deadline during a supervised Linux update

This standalone experiment accompanies [stablyai/orca#89920](https://github.com/stablyai/orca/pull/89920). It exercises one way a pending update can be lost in [#88492](https://github.com/stablyai/orca/issues/88492). The two pauses are deliberate. The reporter's journal doesn't establish which services were slow on their host.

The [smaller Bun example](../reproduce-orcad-update-shutdown.mjs) needs no release downloads. It also checks rollback when a candidate fails its health check.

## What runs

The server, supervisor, watcher, terminal, RPC client, updater and new release are real. No desktop, systemd, external accounts or provider credentials are needed. A local ACP fixture returns a partial response and leaves the turn open on cancellation. It exits 600 ms after stdin closes.

1. Serve the official 1.4.325 release and its checksum list over loopback. Let 1.4.324 check, download and stage it through the updater RPCs.
2. Verify a file change, send input to a terminal and start four in-progress chats.
3. Pause the watcher child. Ask the server to install 1.4.325. The regular five-second watcher kill timer stays in force. At the first provider stdin EOF, pause the terminal daemon for 7.4 seconds so the final snapshot has to wait.
4. Check the pending record, the old server's exit, activation or failure, and the version and runtime ID over a fresh RPC connection. Read all four original messages and send input to the same terminal process again.

## Prepare the files

Use a disposable, clean checkout of the [1.4.324 sources](https://github.com/stablyai/orca/tree/d785a30f152398afcc3be6f59f7c3c41b3a38d4c) with the dependencies and workspace packages built per [the contributor guide](https://github.com/stablyai/orca/blob/v1.4.324/.github/CONTRIBUTING.md#local-setup). Use Node 24. Keep this fork's `repro/orcad-update-shutdown` branch in a separate directory with commits `d65aae634` and `d04d36d5b` available.

Set `FORK` to the absolute path to that fork checkout and `LAB` to an empty directory outside both checkouts. From the 1.4.324 checkout, run the following commands in a single Bash shell. They check the release digests, rebuild the server entry points for the comparison and apply the one-file change **only to this disposable checkout**.

```bash
set -eu
export ORCA_BACKGROUND_LAUNCH=1 GOMAXPROCS=2 RAYON_NUM_THREADS=2
: "${FORK:?set FORK}" "${LAB:?set LAB}"
PROBE="$FORK/config/scripts/diagnostics/runtime-lifecycle/linux-supervised-update"
test "$(git rev-parse HEAD)" = d785a30f152398afcc3be6f59f7c3c41b3a38d4c
test -z "$(git status --porcelain)"
for tag in v1.4.324 v1.4.325; do
  mkdir -p "$LAB/download/$tag"
  curl --fail --location --max-time 240 \
    "https://github.com/stablyai/orca/releases/download/$tag/orca-server-linux-x64.tar.gz" \
    -o "$LAB/download/$tag/orca-server-linux-x64.tar.gz"
done
curl --fail --location --max-time 60 \
  https://github.com/stablyai/orca/releases/download/v1.4.325/orca-server-sha256sums.txt \
  -o "$LAB/download/v1.4.325/orca-server-sha256sums.txt"
prepare_orca_replay() {
  timeout 150 node "$PROBE/prepare.mjs" "$1" "$LAB/download" "$LAB/$1"
}
prepare_orca_replay package
prepare_orca_replay before
git -C "$FORK" diff d65aae634 d04d36d5b -- src/main/backend/core-runtime-activation.ts > "$LAB/overlap.diff"
git apply --check "$LAB/overlap.diff"
git apply "$LAB/overlap.diff"
prepare_orca_replay after
```

## Run in an isolated guest

Use a fresh, disposable Ubuntu 24.04 Linux x64 VM with only loopback networking, a private process list, Bash, Git, `script` from util-linux, tar and gzip. Give it at least 3 GiB of RAM and enough space to stage a second release. Copy **one** prepared directory into the guest, keeping executable bits and symlinks. Use a short path without spaces, such as `/home/test/run`. Do not mount real profiles or share the host PID namespace. The runner signals only the test installation's watcher and terminal daemon. Destroy the guest after each run, including after failures. A surviving terminal is part of the check.

From the copied directory, choose the command for that run. Use the bundled Node executable.

```bash
# Run each of package, before and after in its own fresh guest.
ORCA_BACKGROUND_LAUNCH=1 timeout 150 ./release/runtimes/node-*/bin/node ./probe/run.mjs --disposable-guest

# In another fresh guest, use the package directory with only the daemon delay.
ORCA_BACKGROUND_LAUNCH=1 timeout 150 ./release/runtimes/node-*/bin/node ./probe/run.mjs --disposable-guest --responsive-watcher
```

A zero exit indicates that the expected outcome was observed. The runner checks the result, without asserting exact elapsed times.

| 1.4.324 build               | Watcher    | Expected on reconnect                          |
| --------------------------- | ---------- | ---------------------------------------------- |
| Official server archive     | Paused     | 1.4.324, error with exit code 1 before cutover |
| Rebuilt from source         | Paused     | 1.4.324, same timeout                          |
| Same source with this patch | Paused     | 1.4.325, idle                                  |
| Official server archive     | Responsive | 1.4.325, idle                                  |

## Measurements

The examples below used Linux x64 builds under Rosetta on an isolated Ubuntu 24.04.5 guest, two virtual CPUs and Node 24.22.3. Times start at the install acknowledgement, about 150 ms before the shutdown timer. The old server's exit time excludes the successor's startup.

| Run                             | First cancellation | Watcher gone | Old server gone | Reconnected |
| ------------------------------- | -----------------: | -----------: | --------------: | ----------- |
| Package                         |           5,207 ms |     5,172 ms |       15,189 ms | 1.4.324     |
| Before                          |           5,197 ms |     5,196 ms |       15,181 ms | 1.4.324     |
| After                           |             189 ms |     5,199 ms |       11,709 ms | 1.4.325     |
| Package with responsive watcher |             206 ms |       192 ms |       11,712 ms | 1.4.325     |

The tarball here is the server-only build `0.1.0+5f72015c2a8e`. A separate run with the additional agent-browser artifact from the official Debian package matched the reporter's build `0.1.0+76e321227799` and gave the same outcome. Full build IDs can differ with local dependencies.

In a separate pair of instrumented builds, the old code started chat cleanup at 5,197 ms. It entered the final terminal snapshot request (`takePendingOutput`) at 10,011 ms and was still waiting at exit. The patch started chat cleanup at 175 ms. The final snapshot ran from 5,226 ms to 11,657 ms. Both cleanup tasks settled before profile finalization. These timing probes are outside the PR and the runner.
