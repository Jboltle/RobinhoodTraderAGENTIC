#!/usr/bin/env bash
# Keeps listen-only.mjs running until its session ends. After a crash the same
# command carries on with the same day, so nothing already saved is lost.
set -u
cd "$(dirname "$0")"
readonly RESTART_WAIT_SECONDS=5
readonly FINISHED=0 NEEDS_A_PERSON=2

umask 077
mkdir -p out
# tee ignores Ctrl+C, so the listener can still say how it ended.
exec > >(tee -ia out/listen-only-console.log) 2>&1

while true; do
  node listen-only.mjs "$@"
  code=$?
  if [ "$code" -eq "$FINISHED" ] || [ "$code" -eq "$NEEDS_A_PERSON" ]; then exit "$code"; fi
  echo "Listener ended with code $code; starting again in $RESTART_WAIT_SECONDS s."
  sleep "$RESTART_WAIT_SECONDS"
done
