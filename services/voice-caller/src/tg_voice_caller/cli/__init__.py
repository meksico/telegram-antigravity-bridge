"""CLI presentation layer for `tg-remind` (`#56`, `REQ-CALL-001`, `REQ-CALL-002`)."""

from tg_voice_caller.cli.main import build_parser, main, parse_at_spec, parse_duration_spec

__all__ = ["build_parser", "main", "parse_at_spec", "parse_duration_spec"]
