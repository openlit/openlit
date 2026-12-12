"""The Strands span processor must be importable.

It once imported ``truncate_content`` and ``truncate_message_content`` from
``openlit.instrumentation.strands.utils``, which defines neither, so the module
failed to load and Strands traces were never enriched.
"""

import importlib


def test_strands_processor_imports():
    module = importlib.import_module("openlit.instrumentation.strands.processor")

    assert callable(module.truncate_content)
    assert callable(module.truncate_message_content)
    assert hasattr(module, "StrandsSpanProcessor")
