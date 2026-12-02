#!/bin/bash
# Start the built dashboard with the configured Node executable.

set -e

cd "$(dirname "${BASH_SOURCE[0]}")"

# Use the same Node major used to build native modules.
export NODE_ENV=production
exec "${NODE_BINARY:-node}" dist/index.js
