# pylint: disable=missing-class-docstring, missing-function-docstring, too-few-public-methods
"""Vault `should_set_env` must refuse runtime-sensitive environment variables."""

from openlit import _is_unsafe_env_key


class TestIsUnsafeEnvKey:
    def test_flags_runtime_sensitive_vars(self):
        for key in [
            "PYTHONPATH",
            "PYTHONSTARTUP",
            "OPENSSL_CONF",
            "SSL_CERT_FILE",
            "PATH",
            "BASH_ENV",
            "GIT_SSH_COMMAND",
            "NODE_OPTIONS",
            "NODE_EXTRA_CA_CERTS",
            "LD_PRELOAD",
            "LD_LIBRARY_PATH",
            "DYLD_INSERT_LIBRARIES",
            "HTTPS_PROXY",
            "http_proxy",
        ]:
            assert _is_unsafe_env_key(key) is True

    def test_allows_ordinary_application_secrets(self):
        for key in ["OPENAI_API_KEY", "DB_PASSWORD", "MY_SERVICE_TOKEN", "STRIPE_KEY"]:
            assert _is_unsafe_env_key(key) is False
