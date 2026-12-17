#!/bin/sh
# Build the .vsix with no network access (Python 3 standard library only)
exec python3 "$(dirname "$0")/build-vsix.py" "$@"
