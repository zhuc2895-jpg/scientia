from __future__ import annotations

import unittest
from unittest import mock

from science_agent import daemon


class DaemonCheckpointTests(unittest.TestCase):
    def test_checkpoint_stops_the_active_run_and_emits_a_recoverable_event(self) -> None:
        process = object()
        with (
            mock.patch.object(daemon, "ACTIVE", {"runId": "run-1", "process": process}),
            mock.patch.object(daemon, "emit") as emit,
            mock.patch.object(daemon, "terminate_process_tree") as terminate,
        ):
            daemon.checkpoint_turn("run-1", {"id": "checkpoint-1", "type": "user-requested"})

        emit.assert_any_call({
            "type": "checkpoint",
            "runId": "run-1",
            "message": "Research Run is waiting for a durable Checkpoint.",
            "checkpoint": {"id": "checkpoint-1", "type": "user-requested"},
        })
        terminate.assert_called_once_with(process)
        self.assertIsNone(daemon.ACTIVE)


if __name__ == "__main__":
    unittest.main()
