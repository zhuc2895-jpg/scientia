from __future__ import annotations

import json
import unittest
from unittest import mock
from types import SimpleNamespace

from science_agent import daemon


class DaemonResearchRunTests(unittest.TestCase):
    def test_checkpoint_stops_the_active_run_and_emits_a_recoverable_event(self) -> None:
        process = object()
        with (
            mock.patch.object(daemon, "ACTIVE", {"runId": "run-1", "process": process}),
            mock.patch.object(daemon, "emit") as emit,
            mock.patch.object(daemon, "terminate_process_tree") as terminate,
        ):
            daemon.checkpoint_research_run("run-1", {"id": "checkpoint-1", "type": "user-requested"})

        emit.assert_any_call({
            "type": "checkpoint",
            "runId": "run-1",
            "message": "Research Run is waiting for a durable Checkpoint.",
            "checkpoint": {"id": "checkpoint-1", "type": "user-requested"},
        })
        terminate.assert_called_once_with(process)
        self.assertIsNone(daemon.ACTIVE)

    def test_approval_response_is_forwarded_to_the_active_bridge(self) -> None:
        stdin = mock.Mock()
        process = SimpleNamespace(stdin=stdin)
        command = {
            "type": "approval-response",
            "runId": "run-1",
            "requestId": "approval-1",
            "outcome": "allowed-once",
        }
        with mock.patch.object(daemon, "ACTIVE", {"runId": "run-1", "process": process}):
            handled = daemon.handle(command)

        self.assertTrue(handled)
        stdin.write.assert_called_once_with(json.dumps(command, ensure_ascii=False) + "\n")
        stdin.flush.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
