from __future__ import annotations

import unittest

from science_agent.checkpoint_contract import (
    create_research_run_checkpoint,
    resolve_research_run_checkpoint,
)


COMPLETE_CHECKPOINT = {
    "id": "checkpoint-1",
    "type": "tool-authorization",
    "trigger": "The Science Agent requests file_write.",
    "risk": "The operation may overwrite an existing artifact.",
    "options": ["Allow once", "Reject"],
    "recommendation": "Allow once only if the target path is expected.",
    "estimatedTimeCost": "One tool operation; model usage continues.",
    "requestedAt": "2026-11-28T01:00:00.000Z",
}


class ResearchRunCheckpointContractTests(unittest.TestCase):
    def test_checkpoint_requires_the_complete_decision_contract(self) -> None:
        with self.assertRaisesRegex(ValueError, "trigger"):
            create_research_run_checkpoint({"id": "checkpoint-1", "type": "tool-authorization"})
        with self.assertRaisesRegex(ValueError, "options"):
            create_research_run_checkpoint({**COMPLETE_CHECKPOINT, "options": ["Only one"]})
        self.assertEqual(create_research_run_checkpoint(COMPLETE_CHECKPOINT), COMPLETE_CHECKPOINT)

    def test_resolving_checkpoint_requires_a_choice_and_rationale(self) -> None:
        resolved = resolve_research_run_checkpoint(
            COMPLETE_CHECKPOINT,
            decision="allowed-once",
            rationale="The output path is the intended report.",
            decided_at="2026-11-28T01:02:00.000Z",
        )
        self.assertEqual(resolved["decision"], "allowed-once")
        self.assertEqual(resolved["rationale"], "The output path is the intended report.")
        with self.assertRaisesRegex(ValueError, "rationale"):
            resolve_research_run_checkpoint(COMPLETE_CHECKPOINT, decision="rejected", rationale="")


if __name__ == "__main__":
    unittest.main()
