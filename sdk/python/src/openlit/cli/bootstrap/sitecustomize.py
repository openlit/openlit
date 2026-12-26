"""Starts OpenLIT before the app when it runs under ``openlit-instrument``.

Python imports ``sitecustomize`` on startup. The CLI puts this directory on
``PYTHONPATH``; ``openlit.init()`` reads its settings from the environment.
"""

import logging
import os

logger = logging.getLogger(__name__)


def initialize() -> None:
    """Start OpenLIT without ever stopping the app."""
    # Leave Python processes the app starts itself alone.
    here = os.path.dirname(os.path.abspath(__file__))
    paths = os.environ.get("PYTHONPATH", "").split(os.pathsep)
    os.environ["PYTHONPATH"] = os.pathsep.join(path for path in paths if path != here)

    try:
        import openlit  # pylint: disable=import-outside-toplevel

        openlit.init()
    except Exception:  # pylint: disable=broad-except
        logger.exception("OpenLIT could not start; the app runs without it")


initialize()
