# Python SDK instructions

These instructions supplement the repository-root `AGENTS.md`.

- Package metadata and release version live in `pyproject.toml`; do not change
  versions outside the release workflow.
- Run `pylint $(git ls-files '*.py')`, `poetry check`, and `poetry build` for
  relevant changes.
- Tests run real libraries against a local server and need no credentials. Some
  libraries cannot be installed together, so there is one environment for each
  `tests/requirements*.txt`; tests skip a library that is not installed.
- Prefer an upstream OpenTelemetry instrumentation. Write our own only for what
  it lacks, on top of `_integration.py`, and add it to `_registry.py`.
- Prices, redaction patterns and test cases are shared with the TypeScript SDK. See
  [`../shared/README.md`](../shared/README.md).

## Updating OpenTelemetry

Dependabot opens one pull request for all `opentelemetry-*` packages. By hand:

1. Change the version ranges in `pyproject.toml`. All GenAI packages use the same
   one, so replace it everywhere at once.
2. Install each `tests/requirements*.txt` afresh and run the tests.
3. Go through `src/openlit/_upstream.py`, the only module that uses private parts
   of `opentelemetry-util-genai`. It holds what the conventions have and that
   package does not yet: delete what the new version has. A test fails if
   something it extends is gone.
4. Look for new upstream instrumentations. To move to one, point the entry in
   `_registry.py` at it and delete ours. Keep its tests: they must still pass.
