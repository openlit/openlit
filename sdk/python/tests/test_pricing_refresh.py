"""Remote price tables need not contain chat models."""

import pytest

from openlit._pricing import Pricing


@pytest.mark.parametrize(
    "table, expected",
    [
        ({"embeddings": {"custom-embedding": 0.25}}, 0.5),
        ({"chat": {}, "embeddings": {"custom-embedding": 0.25}}, 0.5),
        ({"embeddings": {}}, 2.0),
        ({"unrelated": {"custom-embedding": 0.25}}, 2.0),
        ({"embeddings": "invalid"}, 2.0),
        ({}, 2.0),
    ],
)
def test_remote_pricing(server, table, expected):
    """Replace prices from recognized sections and retain them on empty responses."""
    prices = Pricing()
    prices.set({"embeddings": {"custom-embedding": 1.0}})
    server.reply = lambda _path, _body: table
    # Run the same refresh used by the background loader without racing its thread.
    prices._refresh(server.url)  # pylint: disable=protected-access
    assert prices.embedding("custom-embedding", input_tokens=2000) == expected
