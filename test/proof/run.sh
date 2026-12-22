#!/bin/sh
# PROOF ONLY. Runs against a LOCAL PostgreSQL only; the environment is emptied so no key of any service reaches the server.
# usage: test/proof/run.sh <local postgres url> <output folder>
set -eu
case "$1" in *@127.0.0.1:*|*@localhost:*) ;; *) echo "local database only" >&2; exit 2 ;; esac
cd "$(dirname "$0")/../.."
exec env -i PATH="$PATH" HOME="$HOME" NO_COLOR=1 TEST_DATABASE_URL="$1" PROOF_OUT="$2" npx vitest run test/proof
