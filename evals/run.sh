#!/usr/bin/env bash
# Run the eval inside a scope that can't crowd out other work on this machine: at most half the
# cores and 10 GB. Arguments go to run.ts.
cd "$(dirname "$0")"
exec systemd-run --user --scope --quiet -p CPUWeight=20 -p "CPUQuota=$(($(nproc) * 50))%" -p MemoryHigh=9G -p MemoryMax=10G \
  node run.ts "$@"
