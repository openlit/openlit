#!/bin/sh
# Copies what the SDKs ship into the packages that need a copy of their own.
# The TypeScript SDK does this in its build.
set -e
cd "$(dirname "$0")/../.."
for sdk in sdk/python/src/openlit sdk/go/internal/genai; do
  cp assets/pricing.json sdk/shared/redaction.json sdk/shared/tokens.json "$sdk/"
done
