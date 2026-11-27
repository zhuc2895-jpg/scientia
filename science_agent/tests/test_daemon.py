from __future__ import annotations

import json
import unittest
from unittest import mock
from types import SimpleNamespace

from science_agent import daemon


CHECKPOINT = {
    "id": "checkpoint-1",
    "type": "user-requested",
    "trigger": "The user requested a durable Research Run Checkpoint.",
    "risk": "The Research Run will stop until the user decides.",
    "options": ["Continue Research Run", "Cancel Research Run"],
    "recommendation": "Continue after reviewing the latest recorded step.",
    "estimatedTimeCost": "One continuation turn.",
    "requestedAt": "2026-11-28T01:00:00.000Z",
}


class DaemonResearchRunTests(unittest.TestCase):
    def test_checkpoint_stops_the_active_run_and_emits_a_recoverable_event(self) -> None:
        process = object()
        with (
            mock.patch.object(daemon, "ACTIVE", {"runId": "run-1", "process": process}),
            mock.patch.object(daemon, "emit") as emit,
            mock.patch.object(daemon, "terminate_process_tree") as terminate,
        ):
            daemon.checkpoint_research_run("run-1", CHECKPOINT)

        emit.assert_any_call({
            "type": "checkpoint",
            "runId": "run-1",
            "live": False,
            "message": "Research Run is waiting for a durable Checkpoint.",
            "checkpoint": CHECKPOINT,
        })
        terminate.assert_called_once_with(process)
        self.assertIsNone(daemon.ACTIVE)

    def test_checkpoint_decision_is_forwarded_to_the_active_bridge(self) -> None:
        stdin = mock.Mock()
        process = SimpleNamespace(stdin=stdin)
        command = {
            "type": "checkpoint-decision",
            "runId": "run-1",
            "checkpointId": "checkpoint-1",
            "decision": "allowed-once",
            "rationale": "The output path is intended.",
        }
        with mock.patch.object(daemon, "ACTIVE", {"runId": "run-1", "process": process}):
            handled = daemon.handle(command)

        self.assertTrue(handled)
        stdin.write.assert_called_once_with(json.dumps(command, ensure_ascii=False) + "\n")
        stdin.flush.assert_called_once_with()

    def test_shutdown_interrupts_the_active_run_instead_of_cancelling_it(self) -> None:
        process = object()
        with (
            mock.patch.object(daemon, "ACTIVE", {"runId": "run-1", "process": process}),
            mock.patch.object(daemon, "emit") as emit,
            mock.patch.object(daemon, "terminate_process_tree") as terminate,
        ):
            daemon.handle({"type": "shutdown"})

        event_types = [call.args[0].get("type") for call in emit.call_args_list]
        self.assertIn("interrupted", event_types)
        self.assertNotIn("cancelled", event_types)
        terminate.assert_called_once_with(process)
        self.assertIsNone(daemon.ACTIVE)


if __name__ == "__main__":
    unittest.main()
