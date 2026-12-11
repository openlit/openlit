"""Tool schemas with integer-valued floats must hash like the server does.

The server-side ``fingerprint()`` (``snapshot.ts``) parses
``gen_ai.tool.definitions`` with ``JSON.parse`` and re-serializes it with
``JSON.stringify``, which writes ``1.0`` as ``1``.
"""

from openlit.__helpers import compute_agent_version_hash


def _hash(schema_numbers):
    return compute_agent_version_hash(
        system_instructions=None,
        tool_definitions=[
            {
                "type": "function",
                "name": "score",
                "description": "Score an answer",
                "parameters": {
                    "type": "object",
                    "properties": {"confidence": {"type": "number", **schema_numbers}},
                },
            }
        ],
        primary_model="gpt-4o-mini",
        runtime_config={"temperature": 0.2, "top_p": 1.0, "max_tokens": 256},
        providers=["openai"],
    )


def test_integer_valued_floats_match_server_digest():
    """``1.0`` in a schema hashes to the digest the server computes."""
    # Digest of the payload JSON.stringify produces for this definition:
    # {"default":1,"maximum":1,"minimum":0,"type":"number"}
    assert _hash({"minimum": 0.0, "maximum": 1.0, "default": 1.0}) == "fb1ea3a42dab9f8c"


def test_float_and_int_spellings_hash_the_same():
    """``1e16`` and ``10**16`` are the same JSON number."""
    assert _hash({"minimum": 0.0, "maximum": 1e16}) == _hash(
        {"minimum": 0, "maximum": 10**16}
    )


def test_fractional_values_and_booleans_are_untouched():
    """Only integer-valued floats are rewritten."""
    assert _hash({"default": 0.5}) != _hash({"default": 0})
    assert _hash({"default": True}) != _hash({"default": 1})
