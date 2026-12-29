#!/usr/bin/env bash
# Keeps listen-only.mjs running until its session ends. After a crash the same
# command carries on with the same day, so nothing already saved is lost.
set -u
cd "$(dirname "$0")"
readonly MAX_RESTARTS=10 MAX_WAIT_SECONDS=300
readonly FINISHED=0 NEEDS_A_PERSON=2

umask 077
mkdir -p out
# tee ignores Ctrl+C, so the listener can still say how it ended.
exec > >(tee -ia out/listen-only-console.log) 2>&1

restarts=0
wait_seconds=5
while true; do
  node listen-only.mjs "$@"
  code=$?
  if [ "$code" -eq "$FINISHED" ] || [ "$code" -eq "$NEEDS_A_PERSON" ]; then exit "$code"; fi
  if [ "$restarts" -ge "$MAX_RESTARTS" ]; then
    echo "PROBLEM: ended with code $code after $MAX_RESTARTS restarts; not starting again."
    exit "$NEEDS_A_PERSON"
  fi
  restarts=$((restarts + 1))
  echo "Listener ended with code $code; restart $restarts of $MAX_RESTARTS in $wait_seconds s."
  sleep "$wait_seconds"
  wait_seconds=$((wait_seconds * 2 > MAX_WAIT_SECONDS ? MAX_WAIT_SECONDS : wait_seconds * 2))
done
