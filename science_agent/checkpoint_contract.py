from __future__ import annotations

from datetime import datetime, timezone
from typing import Any


CHECKPOINT_DECISIONS = {"continued", "cancelled", "allowed-once", "rejected"}
CHECKPOINT_TEXT_FIELDS = (
    "id",
    "type",
    "trigger",
    "risk",
    "recommendation",
    "estimatedTimeCost",
)


def _required_text(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Checkpoint {label} cannot be empty.")
    return value.strip()


def create_research_run_checkpoint(value: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError("Checkpoint must be an object.")
    checkpoint = {
        field: _required_text(value.get(field), field)
        for field in CHECKPOINT_TEXT_FIELDS
    }
    raw_options = value.get("options")
    options = [
        _required_text(option, "option")
        for option in (raw_options if isinstance(raw_options, list) else [])
    ][:8]
    if len(options) < 2:
        raise ValueError("Checkpoint options require at least two choices.")
    checkpoint["options"] = options
    checkpoint["requestedAt"] = _required_text(
        value.get("requestedAt") or datetime.now(timezone.utc).isoformat(),
        "requestedAt",
    )
    return checkpoint


def resolve_research_run_checkpoint(
    checkpoint: dict[str, Any],
    *,
    decision: str,
    rationale: str,
    decided_at: str | None = None,
) -> dict[str, Any]:
    current = create_research_run_checkpoint(checkpoint)
    if decision not in CHECKPOINT_DECISIONS:
        raise ValueError("Checkpoint decision is invalid.")
    return {
        **current,
        "decision": decision,
        "rationale": _required_text(rationale, "rationale"),
        "decidedAt": _required_text(
            decided_at or datetime.now(timezone.utc).isoformat(),
            "decidedAt",
        ),
    }
