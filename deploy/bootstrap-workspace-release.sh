#!/bin/bash
# Stage an independently built compatibility release for a blocked replacement.
set -euo pipefail
# shellcheck source=deploy/lib.sh
. "$(dirname "$0")/lib.sh"

[ $# -eq 3 ] || die "usage: $0 ROLLOUT WORKSPACE BRIDGE_IMAGE_ID"
rollout=$1 handle=$2 bridge_image=$3
[[ $rollout =~ ^[0-9a-f]{40}\.[a-zA-Z0-9]{6}$ && $handle =~ ^[a-z0-9][a-z0-9-]{0,38}$ \
  && $bridge_image =~ ^sha256:[0-9a-f]{64}$ ]] || die "invalid rollout, workspace, or immutable bridge image ID."
require_linux
require_docker
require_env_file
lock_deployment --nonblock || die "deployment or verification owns the deployment lock; retry after it releases the lock."

store=$workspace_proof_file.rollouts
check_target() {
  [ "$(cat "$store/current")" = "$rollout" ] || die "rollout $rollout is no longer current."
  read_rollout "$store/$rollout"
  [ "$rollout_status" = pending ] && [ -f "$rollout_file.applied" ] || die "rollout $rollout is not applied and pending."
  [[ " $rollout_expected " == *" $handle "* ]] || die "rollout $rollout does not include workspace $handle."
  [ "$(runtime_image)" = "$rollout_image" ] || die "the configured runtime image changed."
  target=$(docker image inspect --format '{{.Id}} {{index .Config.Labels "poise.release"}} {{index .Config.Labels "poise.base"}}' "$rollout_image") \
    || die "cannot inspect the target runtime image."
  read -r target_id target_release target_base <<<"$target"
  [[ $target_id == "$rollout_image_id" && $target_release == "$rollout_sha" && $target_base =~ ^[0-9a-f]{16}$ ]] \
    || die "the target image no longer matches rollout $rollout."
}
check_target

workspace="poise-ws-$handle"
volume="poise-home-$handle"
inspect_workspace() {
  docker inspect --format '{{.Id}} {{.State.Running}} {{index .Config.Labels "poise.managed"}} {{index .Config.Labels "poise.workspace"}} {{index .Config.Labels "poise.base"}} {{.HostConfig.Runtime}} {{range .Mounts}}{{if eq .Destination "/home/poise"}}{{.Type}}:{{.Name}}{{end}}{{end}}' "$workspace"
}
original=$(inspect_workspace) || die "cannot inspect workspace $handle."
read -r container running managed label base runtime mount <<<"$original"
[[ $container =~ ^[0-9a-f]{64}$ && $running == true && $managed == true && $label == "$handle" \
  && $mount == "volume:$volume" && $base =~ ^[0-9a-f]{16}$ && $runtime =~ ^[a-zA-Z0-9_.-]+$ ]] \
  || die "workspace $handle has no verified running container and home volume."
[ "$base" != "$target_base" ] || die "workspace $handle already matches the target base; use the normal rollout."

candidate=$(docker image inspect --format '{{.Id}} {{index .Config.Labels "poise.image"}} {{index .Config.Labels "poise.release"}} {{index .Config.Labels "poise.base"}}' "$bridge_image") \
  || die "bridge image $bridge_image is unavailable locally."
read -r candidate_id kind bridge candidate_base <<<"$candidate"
[[ $candidate_id == "$bridge_image" && $kind == runtime && $candidate_base == "$base" \
  && $bridge =~ ^[0-9a-f]{40}$ && $bridge != "$rollout_sha" ]] \
  || die "bridge must be a distinct Poise release built for the workspace's current base $base."

original_hold() {
  docker exec "$container" node --input-type=module -e '
    const [bridge] = process.argv.slice(1)
    const response = await fetch("http://127.0.0.1:5555/api/service/health", { signal: AbortSignal.timeout(8000) })
    if (!response.ok) throw new Error("workspace health is unavailable")
    const h = await response.json()
    if (h.ok !== true || h.mode !== "service" || typeof h.release !== "string" ||
        !/^[a-f0-9]{40}$/.test(h.release) || h.version !== h.release || h.draining !== false || h.replacement ||
        (h.switching && h.switching !== bridge) ||
        (h.desiredRelease && ![h.release, bridge].includes(h.desiredRelease))) {
      throw new Error("workspace health or another pending transition does not permit a bridge")
    }
    const hold = h.nativeCleanupHold
    if (h.release === bridge && Number.isSafeInteger(hold?.retainedCalls) && hold.retainedCalls > 0) {
      process.stdout.write("running")
    } else if (h.release === bridge || Object.hasOwn(hold ?? {}, "retainedCalls") ||
               typeof hold?.callId !== "string" || !/^[a-f0-9]{32}$/.test(hold.callId)) {
      throw new Error("workspace lacks an unclassified cleanup hold or the bridge could not classify it")
    } else {
      process.stdout.write(h.release + " " + hold.callId)
    }
  ' "$bridge"
}
hold=$(original_hold) || die "cannot confirm the original cleanup hold for $handle."
if [ "$hold" = running ]; then
  say "Workspace $handle is running bridge $bridge. Normal rollout $rollout still needs verification."
  exit 0
fi
say "Workspace $handle is on ${hold%% *} with cleanup held for Call ${hold#* }. Installing bridge $bridge for base $base."

docker run --rm --pull=never --runtime "$runtime" --network none --cap-drop ALL --security-opt no-new-privileges \
  --memory 1g --cpus 2 --pids-limit 256 --user 10001:10001 \
  --mount "type=volume,source=$volume,target=/home/poise" \
  --entrypoint /opt/poise-runtime/install-release.sh "$bridge_image" \
  || die "bridge installation failed; the running workspace has been left on its current release."
installed="/home/poise/.poise/releases/$bridge"
docker exec "$container" node --input-type=module -e '
  import { createRequire } from "node:module"
  import { readFileSync } from "node:fs"
  const [installed, release, base] = process.argv.slice(1)
  if (readFileSync(installed + "/base", "utf8").trim() !== base ||
      readFileSync(installed + "/poise/RELEASE", "utf8").trim() !== release) throw new Error("bridge install differs from its image")
  const db = new (createRequire(installed + "/poise/package.json")("better-sqlite3"))(":memory:")
  db.close()
' "$installed" "$bridge" "$base" || die "bridge application dependencies are incompatible with the running workspace."
docker exec "$container" "$installed/venv/bin/python" -B -c '
import importlib.util
import sqlite3
import ssl

assert all(importlib.util.find_spec(module) is not None for module in ("agent_interface", "github_interface", "github_datastore"))
with sqlite3.connect(":memory:") as database:
    database.execute("select 1")
' || die "bridge Caller dependencies are incompatible with the running workspace."

check_target
[ "$(inspect_workspace)" = "$original" ] || die "workspace $handle changed during bridge installation."
[ "$(original_hold)" = "$hold" ] || die "workspace $handle changed its cleanup or release state during installation."
answer=$(docker exec "$container" curl -fsS --max-time 10 -H 'Content-Type: application/json' \
  --data-binary "{\"release\":\"$bridge\"}" http://127.0.0.1:5555/api/service/switch) \
  || die "the bridge switch was not confirmed; inspect workspace health before retrying."
[[ $(health_field "$answer" release) == "$bridge" && $answer =~ \"switching\":[[:space:]]*true ]] \
  || die "the workspace did not confirm the bridge switch."
say "Workspace $handle accepted bridge $bridge. Verify the normal drain and target release with $deploy/verify.sh $rollout."
