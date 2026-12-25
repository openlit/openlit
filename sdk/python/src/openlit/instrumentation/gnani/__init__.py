"""OpenTelemetry instrumentation for the Gnani speech SDK."""

from functools import partial
from importlib import import_module, metadata

from opentelemetry import trace
from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
from opentelemetry.instrumentation.utils import unwrap
from wrapt import wrap_function_wrapper

from openlit._config import OpenlitConfig

from . import stt, tts
from ._span import SpeechSpan


class GnaniInstrumentor(BaseInstrumentor):
    """Trace public Gnani requests while preserving their native return types."""

    _hooks = ()

    def instrumentation_dependencies(self):
        return ("gnani-vachana >= 0.12.0, < 1",)

    def _instrument(self, **kwargs):
        self._hooks = []
        OpenlitConfig()
        tracer = trace.get_tracer(
            __name__, tracer_provider=kwargs.get("tracer_provider")
        )
        version = metadata.version("gnani-vachana")

        def patch(module, name, method, wrapper):
            cls = getattr(import_module(module), name)
            wrap_function_wrapper(cls, method, wrapper)
            self._hooks.append((cls, method))

        make_span = partial(SpeechSpan, tracer, version, settings=kwargs)
        stt.register(patch, make_span)
        tts.register(patch, make_span)

    def _uninstrument(self, **kwargs):
        for cls, method in reversed(self._hooks):
            unwrap(cls, method)
        self._hooks.clear()
