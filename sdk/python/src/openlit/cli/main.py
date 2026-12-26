#!/usr/bin/env python3
"""
OpenLIT Auto-Instrumentation CLI

This module provides a CLI tool for auto-instrumenting Python applications
with OpenLIT observability without requiring code changes.

Usage:
    openlit-instrument --service_name myapp --otlp_endpoint https://cloud.openlit.io python app.py
"""

import argparse
import logging
import os
import sys
from shutil import which
from typing import Any
from urllib.parse import quote

from openlit.cli.config import PARAMETER_CONFIG

logger = logging.getLogger(__name__)

_RESOURCE_ATTRIBUTES = "OTEL_RESOURCE_ATTRIBUTES"


def _spellings(name: str) -> list[str]:
    """Give a flag as the function parameter is written, and with hyphens."""
    return list(dict.fromkeys((f"--{name}", f"--{name.replace('_', '-')}")))


def _where(config: dict[str, Any]) -> str:
    """Say where a setting is in the environment."""
    return config.get("env_var") or (
        f"{_RESOURCE_ATTRIBUTES}={config['resource_attribute']}=..."
    )


def parse_arguments() -> tuple:
    """Parse command line arguments and return parsed args and target command."""
    # Build environment variables help text
    env_vars_help = []
    for param_name, config in PARAMETER_CONFIG.items():
        env_var = _where(config)
        help_text = config.get("cli_help", "")
        env_vars_help.append(f"  {env_var:<50} {help_text}")

    parser = argparse.ArgumentParser(
        prog="openlit-instrument",
        description="Auto-instrument Python applications with OpenLIT observability",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=f"""
Examples:
  # Using CLI arguments
  openlit-instrument --service_name myapp --environment production python app.py
  
  # Using environment variables (takes precedence over CLI args)
  OTEL_SERVICE_NAME=myapp OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production openlit-instrument python app.py
  
  # Mixed usage
  openlit-instrument --otlp_endpoint https://cloud.openlit.io python app.py
  
  # Disable specific instrumentations
  openlit-instrument --disabled_instrumentors chromadb,pinecone python main.py

Environment Variables (take precedence over CLI arguments):
  Configure OpenLIT using these environment variables:
{chr(10).join(env_vars_help)}
        """,
    )

    # Dynamically add CLI arguments from PARAMETER_CONFIG
    for param_name, config in PARAMETER_CONFIG.items():
        cli_args = _spellings(param_name)
        cli_help = f"{config.get('cli_help', '')} (equivalent to {_where(config)})"
        cli_type = config.get("cli_type", str)

        if cli_type is bool:
            # default=None (instead of store_true's implicit False) so that an
            # unset flag is distinguishable from an explicit False.
            if config.get("has_negation"):
                # Mutually exclusive group: specifying both the positive and
                # negative form is rejected instead of silently keeping the
                # last one.
                group = parser.add_mutually_exclusive_group()
                group.add_argument(
                    *cli_args, action="store_true", default=None, help=cli_help
                )
                group.add_argument(
                    *_spellings(f"no_{param_name}"),
                    dest=param_name,
                    action="store_false",
                    default=None,
                    help=f"Disable: {cli_help}",
                )
            else:
                parser.add_argument(
                    *cli_args, action="store_true", default=None, help=cli_help
                )
        else:
            parser.add_argument(*cli_args, help=cli_help)

    parser.add_argument("--version", action="version", version="%(prog)s 1.0.0")

    # Use OpenTelemetry's approach: command and command_args with REMAINDER
    parser.add_argument("command", help="Your Python application.")
    parser.add_argument(
        "command_args",
        help="Arguments for your application.",
        nargs=argparse.REMAINDER,
    )

    args = parser.parse_args()

    # Reconstruct target command from OpenTelemetry's format
    target_command = [args.command] + args.command_args

    return args, target_command


def set_environment_from_cli_args(args) -> None:
    """Set environment variables from CLI arguments (only if env vars are not already set)."""
    # Dynamically map CLI arguments to environment variables from PARAMETER_CONFIG

    for param_name, config in PARAMETER_CONFIG.items():
        env_var = config.get("env_var")
        if not env_var:
            _add_resource_attribute(
                config["resource_attribute"], getattr(args, param_name, None)
            )
            continue

        # Only set if environment variable is not already set (env vars take precedence)
        if not {env_var, config.get("other_env_var")} & set(os.environ):
            cli_value = getattr(args, param_name, None)
            if cli_value is not None:
                # Handle boolean values
                if isinstance(cli_value, bool):
                    os.environ[env_var] = "true" if cli_value else "false"
                else:
                    os.environ[env_var] = str(cli_value)


def _add_resource_attribute(name: str, value: str | None) -> None:
    """Add to OpenTelemetry's list of what describes the service, unless it is there."""
    given = os.environ.get(_RESOURCE_ATTRIBUTES, "")
    names = {item.partition("=")[0].strip() for item in given.split(",")}
    if value and name not in names:
        added = f"{name}={quote(value, safe='')}"
        os.environ[_RESOURCE_ATTRIBUTES] = f"{given},{added}" if given else added


def setup_python_path() -> None:
    """Setup PYTHONPATH exactly like OpenTelemetry does."""
    python_path = os.environ.get("PYTHONPATH")

    python_path = [] if not python_path else python_path.split(os.pathsep)
    # Add current working directory (like OpenTelemetry does)
    cwd_path = os.getcwd()
    if cwd_path not in python_path:
        python_path.insert(0, cwd_path)

    # Add bootstrap directory path
    current_dir = os.path.dirname(os.path.abspath(__file__))
    bootstrap_path = os.path.join(current_dir, "bootstrap")

    # Ensure the directory exists
    os.makedirs(bootstrap_path, exist_ok=True)

    # Remove bootstrap path if it exists, then add at beginning
    python_path = [path for path in python_path if path != bootstrap_path]
    python_path.insert(0, bootstrap_path)

    os.environ["PYTHONPATH"] = os.pathsep.join(python_path)


def run() -> int:
    """Start the app in place of this process. Returns an exit status if it cannot."""
    try:
        args, target_command = parse_arguments()
        set_environment_from_cli_args(args)
        setup_python_path()
    except KeyboardInterrupt:
        return 130
    except Exception as error:  # pylint: disable=broad-except
        logger.error("openlit-instrument failed: %s", error)
        return 1
    command = target_command[0]
    try:
        os.execvp(which(command) or command, target_command)
    except FileNotFoundError:
        logger.error("Command not found: %s", command)
        return 127
    except OSError as error:
        logger.error("Could not run %s: %s", command, error)
    return 126


if __name__ == "__main__":
    sys.exit(run())
