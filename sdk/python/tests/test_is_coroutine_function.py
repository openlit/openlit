"""``is_coroutine_function`` gives the same answer as the deprecated
``asyncio.iscoroutinefunction`` without its DeprecationWarning, including for
callables marked async the pre-3.12 way (as ``asgiref`` does), which
``inspect.iscoroutinefunction`` does not recognise.
"""

import asyncio
import asyncio.coroutines
import functools
import warnings

import pytest

from openlit.__helpers import is_coroutine_function


async def _async_fn():
    return 1


def _sync_fn():
    return 1


def test_async_and_sync_functions():
    with warnings.catch_warnings():
        warnings.simplefilter("error", DeprecationWarning)
        assert is_coroutine_function(_async_fn)
        assert is_coroutine_function(functools.partial(_async_fn))
        assert not is_coroutine_function(_sync_fn)
        assert not is_coroutine_function(None)


@pytest.mark.skipif(
    getattr(asyncio.coroutines, "_is_coroutine", None) is None,
    reason="this Python has no legacy coroutine marker",
)
def test_legacy_marked_callable_is_async():
    def marked():
        return _async_fn()

    marked._is_coroutine = asyncio.coroutines._is_coroutine

    assert is_coroutine_function(marked)
