"""``server.port`` follows the URL scheme when the base URL carries no explicit port."""

from types import SimpleNamespace

import httpx
import pytest

from openlit.__helpers import set_server_address_and_port


def _client(base_url):
    return SimpleNamespace(_client=SimpleNamespace(base_url=base_url))


@pytest.mark.parametrize(
    "base_url, default_port, expected",
    [
        ("https://gateway.internal/v1", 11434, ("gateway.internal", 443)),
        ("http://gateway.internal/v1", 443, ("gateway.internal", 80)),
        ("http://ollama-host", 11434, ("ollama-host", 80)),
        ("http://gateway.internal:8080/v1", 443, ("gateway.internal", 8080)),
        ("https://gateway.internal:8443", 443, ("gateway.internal", 8443)),
    ],
)
def test_string_base_url_uses_scheme_default_port(base_url, default_port, expected):
    """A portless http URL is port 80 and a portless https URL is port 443, not the provider default."""
    assert set_server_address_and_port(_client(base_url), "api.example.com", default_port) == expected


@pytest.mark.parametrize(
    "base_url, expected",
    [
        ("http://gateway.internal/v1", ("gateway.internal", 80)),
        ("https://gateway.internal/v1", ("gateway.internal", 443)),
        ("http://gateway.internal:8080/v1", ("gateway.internal", 8080)),
    ],
)
def test_httpx_url_base_url_uses_scheme_default_port(base_url, expected):
    """httpx reports port None for a scheme's default port, as the OpenAI client's base_url does."""
    assert set_server_address_and_port(_client(httpx.URL(base_url)), "api.openai.com", 11434) == expected


def test_object_without_scheme_keeps_provider_default_port():
    """Objects that expose only a host (vector DB configs) keep the caller's default."""
    config = SimpleNamespace(host=SimpleNamespace(host="index.example.com", port=None))
    client = SimpleNamespace(config=config)
    assert set_server_address_and_port(client, "localhost", 6333) == ("index.example.com", 6333)


def test_bare_hostname_keeps_provider_default_port():
    """A bare hostname has no scheme to infer from, so the default still applies."""
    assert set_server_address_and_port(_client("ollama-host"), "localhost", 11434) == (
        "ollama-host",
        11434,
    )


def test_out_of_range_port_falls_back_instead_of_raising():
    """urlparse raises ValueError for an invalid port; instrumentation must not break the call."""
    assert set_server_address_and_port(_client("http://h:99999"), "api.example.com", 443) == ("h", 443)
    assert set_server_address_and_port(_client("https://h:99999"), "api.example.com", 80) == ("h", 80)


def test_no_base_url_uses_defaults():
    """Without any base URL the caller's defaults are returned unchanged."""
    assert set_server_address_and_port(SimpleNamespace(), "api.example.com", 443) == (
        "api.example.com",
        443,
    )
