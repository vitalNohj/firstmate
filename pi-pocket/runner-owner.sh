#!/usr/bin/env bash
# runner-owner.sh pi-pocket-runner-v1 claim <home> <installation-uuid> <home-uuid>
#     <conversation> <generation-uuid> [<exact previous owner line>]
# Claim the runner home's native lock slot and run its bounded startup preview.
# Print a status line followed by an owner line (held) or digest (started).
# Only pass a previous owner line for an observed archive or an explicit handoff.
# rebind-prepare, rebind-prepare-undo, rebind-cancel, rebind-commit and rebind use the claim arguments
# and require the exact previous owner. They keep the settled generation, startup receipt, supervisor
# state and worker leases.
# Prepare freezes the previous owner's lifecycle commands before listing workers under the claim mutex.
# If the successor already owns the lock, it only lists workers for receipt recovery.
# An Undo preparation also needs Pocket's durable decision, recorded by commit, before rebind publishes it.
# Cancel releases only an uncommitted preparation and prints committed otherwise.
# Rebind publishes the owner and updates the workers.
#
# runner-owner.sh pi-pocket-runner-v1 <verify-owner|poll|verify|drain|ack|inbox-read|inbox-reply|inbox-ack|read>
#     <home> <installation-uuid> <home-uuid> <conversation> <generation-uuid> [<operation args>...]
# Verify the settled claim and delegate one finite operation while holding the claim mutex.
# verify-owner only checks the existing claim. It does not claim, run startup, or check queue health.
# try-worker-run returns a bare busy receipt if it cannot reserve the slot.
# Pocket can retry that unstarted operation after rechecking its own authority.
# The name distinguishes this from older helpers that can wait in worker-run.
#
# runner-owner.sh pi-pocket-runner-v1 recover <home> <installation-uuid> <home-uuid>
#     <conversation> <generation-uuid>
# Attended recovery only: verify locally that all startup work has stopped
# before using this on the exact interrupted owner. Not a normal release path.
set -eu
umask 077

version=pi-pocket-runner-v1
[ "$#" -ge 7 ] && [ "$#" -le 14 ] && [ "$1" = "$version" ] || exit 2
operation=$2
home=$3
installation=$4
home_id=$5
conversation=$6
generation=$7
shift 7
previous=
case "$operation" in
  claim) [ "$#" -le 1 ] || exit 2; previous=${1:-} ;;
  rebind|rebind-prepare|rebind-prepare-undo|rebind-cancel|rebind-commit) [ "$#" -eq 1 ] || exit 2; previous=$1 ;;
  recover) [ "$#" -eq 0 ] || exit 2 ;;
  branch-posture-enter) [ "$#" -ge 1 ] && [ "$#" -le 7 ] || exit 2 ;;
  verify-owner) [ "$#" -eq 0 ] || exit 2 ;;
  try-worker-run) [ "$#" -ge 2 ] && [ "$#" -le 3 ] || exit 2; operation=worker-run ;;
  poll|verify|drain|ack|inbox-read|inbox-reply|inbox-ack|read|handoff-check|branch-*|worker-*) [ "$#" -le 3 ] || exit 2 ;;
  *) exit 2 ;;
esac

refuse() {
  printf '%s\n' "$1"
  [ "$operation" != recover ] || exit 1
  exit 0
}
root=$(builtin cd -P -- "${BASH_SOURCE[0]%/*}/.." && pwd -P)
[ "$root" = "$home" ] && [ "$home" = "$(pwd -P)" ] || refuse invalid-home
[ ! -e "$home/.fm-secondmate-home" ] && [ ! -L "$home/.fm-secondmate-home" ] || refuse invalid-home
for name in .git bin config; do
  [ -d "$home/$name" ] && [ ! -L "$home/$name" ] || refuse invalid-home
done
for name in state data; do
  if [ -L "$home/$name" ] || { [ -e "$home/$name" ] && [ ! -d "$home/$name" ]; }; then
    refuse invalid-home
  fi
done
for name in bin/fm-session-lock-lib.sh bin/fm-wake-lib.sh bin/fm-session-start.sh bin/fm-bootstrap.sh config/pi-pocket-home-id; do
  [ -f "$home/$name" ] && [ ! -L "$home/$name" ] || refuse invalid-home
done
if [ "$operation" = claim ]; then
  if ! grep -Fqx "# Pocket runner startup contract: $version" "$home/bin/fm-session-start.sh" \
    || ! grep -Fqx "# Pocket runner startup contract: $version" "$home/bin/fm-bootstrap.sh"; then
    refuse invalid-home
  fi
fi

# Do not let a runner's inherited Firstmate or Git overrides select another
# home, state directory, harness, timeout, or checkout for this one operation.
unset "${!FM_@}" GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
export FM_HOME="$home"
STATE="$home/state"
# shellcheck source=bin/fm-session-lock-lib.sh
. "$home/bin/fm-session-lock-lib.sh"
for predicate in fm_pocket_runner_lock_record fm_pocket_runner_start_settled fm_pocket_runner_start_complete; do
  declare -F "$predicate" >/dev/null || refuse invalid-home
done
fm_pocket_runner_uuid "$installation" && fm_pocket_runner_uuid "$home_id" && fm_pocket_runner_uuid "$generation" \
  && [[ "$conversation" =~ ^[A-Za-z0-9._:-]{1,128}$ ]] || exit 2
valid_marker() {
  [ -f "$home/config/pi-pocket-home-id" ] && [ ! -L "$home/config/pi-pocket-home-id" ] \
    && [ "$(head -c 65 "$home/config/pi-pocket-home-id" | tr 'A-F' 'a-f')" = "$home_id" ]
}
valid_marker || refuse invalid-home
# shellcheck source=bin/fm-wake-lib.sh
. "$home/bin/fm-wake-lib.sh"

lock="$STATE/.lock"
mutex="$STATE/.lock.acquire"
slot="$lock/runner-worker-command"
owner_line="$version"$'\t'"$installation"$'\t'"$home_id"$'\t'"$conversation"$'\t'"$generation"

# The shared mutex uses a symlink to an adjacent private owner directory. Do
# not send the library into a foreign or malformed target during stale cleanup.
valid_mutex_path() {
  local path=$1 target suffix
  if [ -L "$path" ]; then
    target=$(readlink "$path") || return 1
    suffix=${target#"$path.owner."}
    [ "$target" != "$suffix" ] && [[ "$suffix" =~ ^[A-Za-z0-9._-]+$ ]] \
      && [ -d "$target" ] && [ ! -L "$target" ] \
      && [ ! -L "$target/pid" ] && { [ ! -e "$target/pid" ] || [ -f "$target/pid" ]; } \
      && [ ! -L "$target/pid-start" ] && { [ ! -e "$target/pid-start" ] || [ -f "$target/pid-start" ]; }
  else
    [ ! -e "$path" ]
  fi
}
safe_mutex() { valid_mutex_path "$mutex" && valid_mutex_path "$mutex.steal"; }
stage_dir="" owner_tmp=""
cleanup() {
  if [ -n "$owner_tmp" ]; then rm -f -- "$owner_tmp"; fi
  if [ -n "$stage_dir" ]; then
    rm -f "$stage_dir/owner"
    rmdir "$stage_dir" 2>/dev/null || true
  fi
  fm_lock_release "$mutex"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
case "$operation" in
  recover|poll|worker-run) safe_mutex && fm_lock_try_acquire "$mutex" || refuse busy ;;
  # Let a finite poll finish before claiming or comparing a predecessor.
  *) safe_mutex && fm_lock_acquire_wait_bounded "$mutex" 2 || refuse busy ;;
esac

retire() {
  local old=$1 old_generation=${1##*$'\t'}
  local retired="$STATE/.lock.runner-retired-$old_generation"
  [ "$(fm_pocket_runner_lock_record "$STATE")" = "$old" ] || refuse changed
  [ ! -e "$retired" ] && [ ! -L "$retired" ] || refuse changed
  mv "$lock" "$retired" || refuse unavailable
}

workers_settled() {
  local worker="$home/pi-pocket/runner-worker.mjs"
  [ ! -e "$handoff" ] && [ ! -L "$handoff" ] || refuse changed
  [ ! -e "$slot" ] && [ ! -L "$slot" ] || refuse busy
  if [ -e "$lock/runner-workers" ] || [ -L "$lock/runner-workers" ]; then
    [ -f "$worker" ] && [ ! -L "$worker" ] || refuse busy
    node "$worker" worker-handoff "" "$1" || refuse workers-pending
  fi
}

valid_marker || refuse invalid-home
handoff="$lock/runner-handoff"
if [[ "$operation" = rebind || "$operation" = rebind-* ]]; then
  prefix="$version"$'\t'"$installation"$'\t'"$home_id"$'\t'
  old_id=${previous#"$prefix"}
  old_id=${old_id%$'\t'"$generation"}
  [[ "$old_id" =~ ^[1-9][0-9]*$ && "$conversation" =~ ^[1-9][0-9]*$ && "$old_id" != "$conversation" ]] \
    && [ "$previous" = "$prefix$old_id"$'\t'"$generation" ] || refuse foreign
  owner=$(fm_pocket_runner_lock_record "$STATE") || refuse foreign
  [ "$owner" = "$previous" ] || [ "$owner" = "$owner_line" ] || refuse changed
  fm_pocket_runner_start_complete "$STATE" "$generation" || refuse incomplete
  # A plain fence is an archive preparation, or one from a drop-in that predates the Undo commit.
  fence="$previous"$'\n'"$owner_line"
  undo_fence="$fence"$'\nundo'
  committed="$fence"$'\ncommitted'
  fence_state=none
  if [ -e "$handoff" ] || [ -L "$handoff" ]; then
    [ -f "$handoff" ] && [ ! -L "$handoff" ] && [ -O "$handoff" ] || refuse changed
    case "$(cat "$handoff")" in
      "$fence") fence_state=plain ;;
      "$undo_fence") fence_state=undo ;;
      "$committed") fence_state=committed ;;
      *) refuse changed ;;
    esac
  elif [[ "$operation" = rebind || "$operation" = rebind-commit ]] && [ "$owner" = "$previous" ]; then
    refuse changed
  fi
  # Pocket's commit decision, not the Undo fence alone, lets the successor publish. An in-flight rebind
  # sent before that decision cannot publish after an archive releases the preparation.
  if [ "$operation" = rebind ] && [ "$owner" = "$previous" ] && [ "$fence_state" = undo ]; then
    refuse uncommitted
  fi
  if [ "$operation" = rebind-cancel ]; then
    [ "$owner" = "$previous" ] || refuse changed
    [ "$fence_state" != committed ] || refuse committed
    rm -f -- "$handoff" || refuse unavailable
    printf 'cancelled\n'
    exit 0
  fi
  if [ "$operation" = rebind-commit ]; then
    if [ "$owner" = "$previous" ]; then
      case "$fence_state" in
        undo)
          owner_tmp=$(mktemp "$lock/handoff.pending.XXXXXX") || refuse unavailable
          printf '%s\n' "$committed" > "$owner_tmp" || refuse unavailable
          mv -f "$owner_tmp" "$handoff" || refuse unavailable
          owner_tmp= ;;
        committed) ;;
        *) refuse changed ;;
      esac
    fi
    printf 'committed\n'
    exit 0
  fi
  [ ! -e "$slot" ] && [ ! -L "$slot" ] || refuse busy
  worker="$home/pi-pocket/runner-worker.mjs"
  [ -f "$worker" ] && [ ! -L "$worker" ] || refuse unavailable
  export FM_POCKET_RUNNER_COMMAND="$generation"
  if [[ "$operation" = rebind-prepare* ]]; then
    children=$(node "$worker" worker-rebind-check "$old_id" "$conversation") || refuse workers-pending
    next=
    if [ "$owner" = "$previous" ]; then
      # An Undo also takes over a plain fence left by an older drop-in. Nothing replaces an Undo fence.
      if [ "$operation" = rebind-prepare-undo ] && [[ "$fence_state" = none || "$fence_state" = plain ]]; then
        next=$undo_fence
      elif [ "$operation" = rebind-prepare ] && [ "$fence_state" = none ]; then
        next=$fence
      fi
    fi
    if [ -n "$next" ]; then
      owner_tmp=$(mktemp "$lock/handoff.pending.XXXXXX") || refuse unavailable
      printf '%s\n' "$next" > "$owner_tmp" && mv -f "$owner_tmp" "$handoff" || refuse unavailable
      owner_tmp=
    fi
    printf '%s\n' "$children"
    exit 0
  fi
  # Validate before publishing; workers are never rewritten while the predecessor still owns the lock.
  # The server keeps a pending handoff until this idempotent repair and its own index both finish.
  node "$worker" worker-rebind-check "$old_id" "$conversation" >/dev/null || refuse workers-pending
  if [ "$owner" = "$previous" ]; then
    owner_tmp=$(mktemp "$lock/owner.pending.XXXXXX") || refuse unavailable
    printf '%s\n' "$owner_line" > "$owner_tmp" || refuse unavailable
    mv -f "$owner_tmp" "$lock/owner" || refuse unavailable
    owner_tmp=
  fi
  node "$worker" worker-rebind "$old_id" "$conversation" || refuse workers-pending
  rm -f -- "$handoff" || refuse unavailable
  printf 'rebound\n'
  exit 0
fi

if [ "$operation" != claim ] && [ "$operation" != recover ]; then
  [ "$(fm_pocket_runner_lock_record "$STATE")" = "$owner_line" ] || refuse changed
  fm_pocket_runner_start_complete "$STATE" "$generation" || refuse incomplete
  if [ -e "$handoff" ] || [ -L "$handoff" ]; then
    case "$operation" in worker-*|branch-*|handoff-check) refuse changed ;; esac
  fi
  export FM_POCKET_RUNNER_COMMAND="$generation" FM_POCKET_RUNNER_HELPER_PID="$$"
  case "$operation" in
    verify-owner) printf 'verified\n'; exit 0 ;;
    handoff-check)
      [ "$#" -eq 0 ] || exit 2
      workers_settled "$generation"
      exit 0
      ;;
    worker-*)
      worker="$home/pi-pocket/runner-worker.mjs"
      [ -f "$worker" ] && [ ! -L "$worker" ] || refuse unavailable
      if [ "$operation" = worker-run ]; then
        [ ! -e "$slot" ] && [ ! -L "$slot" ] || refuse busy
        if [ "$#" -eq 3 ]; then node "$worker" worker-authorize "$conversation" "$@" || exit 1; fi
        identity=$(fm_pid_identity "$$") || refuse unavailable
        if ! mkdir -m 700 -- "$slot"; then
          printf '%s\n' 'Could not create runner-worker-command; this operation did not start.' >&2
          exit 1
        fi
        trap 'rm -f -- "$slot/holder" "$slot/scope"; rmdir -- "$slot"; cleanup' EXIT
        printf '%s\n%s\n' "$$" "$identity" > "$slot/holder"
        # The command waits for bridge requests to be served by bounded, separately verified calls.
        fm_lock_release "$mutex"
        node "$worker" "$operation" "$conversation" "$@"
      else
        if [ "$operation" = worker-next ]; then
          [ -f "$slot/holder" ] && [ ! -L "$slot/holder" ] || exit 0
          { read -r worker_pid; read -r worker_identity; } < "$slot/holder" || exit 1
          [[ "$worker_pid" =~ ^[1-9][0-9]{0,9}$ ]] && [ "$(fm_pid_identity "$worker_pid")" = "$worker_identity" ] || exit 1
          export FM_POCKET_RUNNER_WRITER_ROOT="$worker_pid"
        fi
        node "$worker" "$operation" "$conversation" "$@"
      fi
      exit "$?"
      ;;
  esac
  monitor="$home/pi-pocket/runner-monitor.sh"
  case "$operation" in
    branch-*) monitor="$home/pi-pocket/runner-supervision.sh" ;;
  esac
  [ -f "$monitor" ] && [ ! -L "$monitor" ] || refuse unavailable
  # Keep the holder in the child's ancestry until the operation finishes.
  # shellcheck source=bin/fm-timeout-lib.sh
  . "$home/bin/fm-timeout-lib.sh"
  fm_run_timed 8 bash "$monitor" "$operation" "$@"
  exit "$?"
fi

retire_dead_legacy() {
  command -v node >/dev/null 2>&1 || return 1
  node - "$lock" <<'JS'
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = process.argv[2];
if (!['linux', 'darwin'].includes(process.platform)) process.exit(1);
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
function snapshot() {
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size < 2n || stat.size > 11n) throw Error('not a native PID file');
    const bytes = Buffer.alloc(12);
    const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return { stat, bytes: bytes.subarray(0, n) };
  } finally { fs.closeSync(fd); }
}
function gone(pid) {
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}
try {
  const before = snapshot();
  const pidText = before.bytes.toString('latin1');
  if (!/^[1-9][0-9]{0,9}\n$/.test(pidText)) process.exit(1);
  const pid = Number(pidText);
  if (pid > 2147483647 || !gone(pid)) process.exit(1);
  const after = snapshot();
  if (!before.bytes.equals(after.bytes) || !['dev', 'ino', 'ctimeNs', 'mtimeNs', 'size'].every(k => before.stat[k] === after.stat[k]) || !gone(pid)) process.exit(1);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const suffix = `.legacy-dead-${stamp}.${randomUUID()}`;
  // Reserve a unique sibling without replacing any existing entry.
  fs.closeSync(fs.openSync(path + suffix, 'wx', 0o600));
  try { fs.renameSync(path, path + suffix); } catch (error) { fs.unlinkSync(path + suffix); throw error; }
  process.stdout.write(`.lock${suffix}`);
} catch { process.exit(1); }
JS
}
legacy=
if [ "$operation" = claim ] && [ -z "$previous" ] && [ -f "$lock" ] && [ ! -L "$lock" ]; then
  [ ! -e "$STATE/.lock.runner-retired-$generation" ] && [ ! -L "$STATE/.lock.runner-retired-$generation" ] || refuse retired
  legacy=$(retire_dead_legacy) || refuse foreign
fi

if [ -e "$lock" ] || [ -L "$lock" ]; then
  owner=$(fm_pocket_runner_lock_record "$STATE") || refuse foreign
  if [ "$operation" = recover ]; then
    [ "$owner" = "$owner_line" ] || refuse changed
    if fm_pocket_runner_start_settled "$STATE" "$generation"; then
      refuse changed
    else
      case "$?" in 1) ;; *) refuse invalid-home ;; esac
    fi
    retire "$owner"
    printf 'recovered\n'
    exit 0
  fi
  if [ "$owner" = "$owner_line" ]; then
    fm_pocket_runner_start_complete "$STATE" "$generation" || refuse incomplete
    printf 'started\n'
    head -c 49152 "$lock/digest"
    exit 0
  fi
  if [ "$owner" != "$previous" ]; then
    printf 'held\n%s\n' "$owner"
    exit 0
  fi
  # Never retire another installation's lock, even with a supplied old record.
  case "$owner" in "$version"$'\t'"$installation"$'\t'"$home_id"$'\t'*) ;; *) refuse foreign ;; esac
  fm_pocket_runner_start_settled "$STATE" "${owner##*$'\t'}" || refuse incomplete
  workers_settled "${owner##*$'\t'}"
elif [ "$operation" = recover ] || [ -n "$previous" ]; then
  refuse changed
fi

[ ! -e "$STATE/.lock.runner-retired-$generation" ] && [ ! -L "$STATE/.lock.runner-retired-$generation" ] || refuse retired
stage_dir=$(mktemp -d "$STATE/.lock.runner-stage.XXXXXX") || refuse unavailable
printf '%s\n' "$owner_line" > "$stage_dir/owner" || refuse unavailable
[ -z "$previous" ] || retire "$previous"
# The claim mutex serializes this rename with native PID-lock publication and
# every other runner claimant. Publishing the owner also records the attempt.
mv "$stage_dir" "$lock" || refuse unavailable
stage_dir=
export FM_POCKET_RUNNER_START="$generation" FM_POCKET_RUNNER_HELPER_PID="$$" FM_SESSION_START_TIMEOUT=80
# Consume the entire stream even after reaching the storage limit. Closing the
# pipe early would turn a partial digest into a spurious startup failure.
"$home/bin/fm-session-start.sh" --source pi-pocket-runner 2>&1 | {
  # Keep the backup name in the startup receipt even if the link drops.
  report=
  if [ -n "$legacy" ]; then
    report="Saved dead legacy lock: $legacy"
    printf '%s\n' "$report"
  fi
  head -c "$((49152 - ${#report} - (${#report} > 0)))"
  cat >/dev/null
} > "$lock/digest.pending" || refuse incomplete
# A pipe's success is not the startup's success. Record quiescence separately
# from its receipt; missing proof remains incomplete even if its PID is gone.
startup_status=${PIPESTATUS[0]}
case "$startup_status" in
  0|73) printf '%s\n' "$generation" > "$lock/settled" || refuse incomplete ;;
  *) refuse incomplete ;;
esac
[ "$startup_status" -eq 0 ] || refuse incomplete
mv "$lock/digest.pending" "$lock/digest" || refuse incomplete
printf 'started\n'
head -c 49152 "$lock/digest"
