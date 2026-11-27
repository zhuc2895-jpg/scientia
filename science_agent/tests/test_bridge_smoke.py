from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
BRIDGE = ROOT / "science_agent" / "bridge.py"
PATCH = ROOT / "science_agent" / "harness.patch.yml"

from science_agent.research_runtime import verified_claim_records
from science_agent.bridge import CheckpointGate, answer_checkpoint_request, summarise_notification


TOOL_CHECKPOINT = {
    "id": "checkpoint-tool-call-1",
    "type": "tool-authorization",
    "trigger": "The Science Agent requests file_write.",
    "risk": "The operation may overwrite an existing artifact.",
    "options": ["Allow once", "Reject"],
    "recommendation": "Allow once only if the target path is expected.",
    "estimatedTimeCost": "One tool operation; model usage continues.",
    "requestedAt": "2026-11-28T01:00:00.000Z",
}


class BridgeSmokeTests(unittest.TestCase):
    def test_bridge_returns_artifacts_and_quality(self) -> None:
        with tempfile.TemporaryDirectory(prefix="scientia-bridge-") as temporary:
            root = Path(temporary)
            workspace = root / "workspace"
            home = root / "dsh-home"
            fake_package = root / "fake-package"
            workspace.mkdir()
            home.mkdir()
            fake_package.mkdir()
            (workspace / "source.md").write_text("A source-backed observation.", encoding="utf-8")
            (fake_package / "deepseek_harness.py").write_text(textwrap.dedent("""
                import json
                import re
                from pathlib import Path

                class Result:
                    session_id = "smoke-session"
                    finish_reason = "completed"
                    final_response = "A source-backed observation [1]. Limitation: synthetic smoke test."

                class DeepSeekHarness:
                    def __init__(self, **kwargs):
                        self.cwd = Path(kwargs["cwd"])
                        (self.cwd / ".science" / "harness-kwargs.json").write_text(json.dumps({
                            "provider": kwargs.get("provider"),
                            "profile": kwargs.get("profile"),
                            "model": kwargs.get("model"),
                            "approvalRequests": kwargs.get("approval_requests"),
                        }), encoding="utf-8")

                    def __enter__(self):
                        return self

                    def __exit__(self, exc_type, exc, traceback):
                        return False

                    def run(self, prompt, session_id=None, on_notification=None):
                        if "Application source registration gate" not in prompt:
                            raise RuntimeError("source registration gate missing from prompt")
                        if "Project Source Library contains 1 registered Source Record(s)" not in prompt:
                            raise RuntimeError("registered source count missing from prompt")
                        if "Application-selected Active Source Set" not in prompt:
                            raise RuntimeError("active source set missing from prompt")
                        if ".science/sources/source.md" not in prompt:
                            raise RuntimeError("registered source locator missing from prompt")
                        if "The Active Source Set is the citation boundary" not in prompt:
                            raise RuntimeError("active source citation boundary missing from prompt")
                        if "contentHash=" not in prompt:
                            raise RuntimeError("active source content hash missing from prompt")
                        if "sourceContentHash" not in prompt:
                            raise RuntimeError("evidence content hash contract missing from prompt")
                        if "verifiedClaims=" not in prompt:
                            raise RuntimeError("verified claims missing from prompt")
                        output_dir = next((self.cwd / ".science" / "outputs").iterdir())
                        (output_dir / "report.md").write_text("A source-backed observation [1].\\n", encoding="utf-8")
                        ledger_match = re.search(r"The evidence ledger is `([^`]+)`", prompt)
                        ledger = self.cwd / ledger_match.group(1)
                        ledger.parent.mkdir(parents=True, exist_ok=True)
                        ledger.write_text(json.dumps({
                            "claim": "A source-backed observation.",
                            "source": "source.md",
                            "sourceContentHash": "a" * 64,
                            "locator": "line 1",
                            "quote": "A source-backed observation.",
                            "confidence": "high",
                            "addedAt": "2026-11-16T00:00:00+00:00",
                            "citationNumber": 1
                        }) + "\\n", encoding="utf-8")
                        return Result()
            """), encoding="utf-8")

            request = {
                "runId": "run-smoke",
                "conversationId": "session-smoke",
                "prompt": "生成一份带引用的研究报告。",
                "workspace": str(workspace),
                "dshHome": str(home),
                "patchPath": str(PATCH),
                "maxTokens": 49152,
                "evidenceMode": True,
                "mode": "literature",
                "modelRouting": {
                    "provider": "local-provider",
                    "profile": "custom-profile",
                    "model": "route-model",
                    "mode": "literature",
                },
                "stageKey": "evidence",
                "activeSources": [{
                    "id": "source-1",
                    "title": "Registered source",
                    "authors": ["Jane Smith"],
                    "year": 2026,
                    "stableIdentifier": "doi:10.1000/smoke",
                    "localLocator": ".science/sources/source.md",
                    "contentHash": "a" * 64,
                    "observedContentHash": "a" * 64,
                    "verificationState": "verified",
                    "freshnessState": "current",
                    "metadata": {
                        "verification": {
                            "locator": "line 1",
                            "quote": "A source-backed observation.",
                            "claim": "A source-backed observation.",
                            "contentHash": "a" * 64,
                        },
                    },
                }],
                "projectSources": [{
                    "id": "source-1",
                    "title": "Registered source",
                    "authors": ["Jane Smith"],
                    "year": 2026,
                    "stableIdentifier": "doi:10.1000/smoke",
                    "localLocator": ".science/sources/source.md",
                    "contentHash": "a" * 64,
                    "observedContentHash": "a" * 64,
                    "verificationState": "verified",
                    "freshnessState": "current",
                    "metadata": {
                        "verification": {
                            "locator": "line 1",
                            "quote": "A source-backed observation.",
                            "claim": "A source-backed observation.",
                            "contentHash": "a" * 64,
                        },
                    },
                }],
                "researchCharter": {
                    "version": 2,
                    "status": "approved",
                    "question": "What does the source support?",
                    "contribution": "Test the run contract.",
                    "scope": "One synthetic source.",
                    "methodConstraints": "Use the supplied source.",
                    "successCriteria": "A traceable report.",
                    "paperType": "Research article",
                    "citationStyle": "Vancouver",
                    "dataPolicy": "standard",
                },
            }
            env = dict(os.environ)
            env["PYTHONPATH"] = str(fake_package) + os.pathsep + env.get("PYTHONPATH", "")
            env.pop("DEEPSEEK_API_KEY", None)
            env["DSH_MODEL"] = "smoke-model"
            completed = subprocess.run(
                [sys.executable, str(BRIDGE)],
                input=json.dumps(request, ensure_ascii=False) + "\n",
                text=True,
                encoding="utf-8",
                capture_output=True,
                cwd=str(ROOT),
                env=env,
                timeout=20,
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
            events = [json.loads(line) for line in completed.stdout.splitlines() if line.strip()]
            result = next(event for event in events if event.get("type") == "result")
            self.assertEqual(result["runId"], "run-smoke")
            self.assertEqual(result["quality"]["warnings"], 0)
            self.assertEqual(result["run"]["stageKey"], "evidence")
            self.assertEqual(result["run"]["researchCharterVersion"], 2)
            self.assertEqual(result["artifacts"][0]["name"], "report.md")
            self.assertEqual(len(result["artifacts"][0]["sha256"]), 64)
            manifests = list((workspace / ".science" / "runs").rglob("manifest.json"))
            self.assertEqual(len(manifests), 1)
            harness_kwargs = json.loads((workspace / ".science" / "harness-kwargs.json").read_text(encoding="utf-8"))
            self.assertEqual(harness_kwargs, {
                "provider": "local-provider",
                "profile": "custom-profile",
                "model": "smoke-model",
                "approvalRequests": False,
            })
            manifest = json.loads(manifests[0].read_text(encoding="utf-8"))
            self.assertEqual(manifest["status"], "completed")
            self.assertEqual(manifest["mode"], "literature")
            self.assertEqual(manifest["stageKey"], "evidence")
            self.assertEqual(manifest["researchCharter"]["version"], 2)


    def test_bridge_returns_a_structured_charter_draft(self) -> None:
        with tempfile.TemporaryDirectory(prefix="scientia-bridge-charter-") as temporary:
            root = Path(temporary)
            workspace = root / "workspace"
            home = root / "dsh-home"
            fake_package = root / "fake-package"
            workspace.mkdir()
            home.mkdir()
            fake_package.mkdir()
            (fake_package / "deepseek_harness.py").write_text(textwrap.dedent("""
                import json
                from pathlib import Path

                class Result:
                    session_id = "charter-session"
                    finish_reason = "completed"
                    final_response = "Drafted the Research Charter for review."

                class DeepSeekHarness:
                    def __init__(self, **kwargs):
                        self.cwd = Path(kwargs["cwd"])

                    def __enter__(self):
                        return self

                    def __exit__(self, exc_type, exc, traceback):
                        return False

                    def run(self, prompt, session_id=None, on_notification=None):
                        if "Application source registration gate" not in prompt:
                            raise RuntimeError("source registration gate missing for empty active set")
                        if "Active Source Set for this Conversation is empty" not in prompt:
                            raise RuntimeError("empty active source set rule missing")
                        output_dir = next((self.cwd / ".science" / "outputs").iterdir())
                        (output_dir / "research-charter.json").write_text(json.dumps({
                            "question": "How does the intervention affect the outcome?",
                            "contribution": "Clarify the current evidence boundary.",
                            "scope": "Adults in randomized trials.",
                            "methodConstraints": "Prefer primary studies.",
                            "successCriteria": "A traceable synthesis.",
                            "paperType": "Review",
                            "citationStyle": "Vancouver",
                            "dataPolicy": "standard"
                        }), encoding="utf-8")
                        return Result()
            """), encoding="utf-8")

            request = {
                "runId": "run-charter-smoke",
                "conversationId": "session-charter-smoke",
                "prompt": "Design a review of the intervention.",
                "workspace": str(workspace),
                "dshHome": str(home),
                "patchPath": str(PATCH),
                "maxTokens": 49152,
                "evidenceMode": True,
                "mode": "literature",
                "projectId": "project-charter-smoke",
                "stageKey": "scoping",
                "charterDraftMode": True,
            }
            env = dict(os.environ)
            env["PYTHONPATH"] = str(fake_package) + os.pathsep + env.get("PYTHONPATH", "")
            env["DEEPSEEK_API_KEY"] = "sk-smoke"
            env["DSH_MODEL"] = "smoke-model"
            completed = subprocess.run(
                [sys.executable, str(BRIDGE)],
                input=json.dumps(request, ensure_ascii=False) + "\n",
                text=True,
                encoding="utf-8",
                capture_output=True,
                cwd=str(ROOT),
                env=env,
                timeout=20,
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            events = [json.loads(line) for line in completed.stdout.splitlines() if line.strip()]
            result = next(event for event in events if event.get("type") == "result")
            self.assertEqual(result["charterDraft"]["question"], "How does the intervention affect the outcome?")
            self.assertEqual(result["charterDraft"]["citationStyle"], "Vancouver")
            self.assertNotIn("charterDraftError", result)
            manifest = list((workspace / ".science" / "runs").rglob("manifest.json"))[0]
            saved = json.loads(manifest.read_text(encoding="utf-8"))
            self.assertEqual(saved["stageKey"], "scoping")
            self.assertEqual(saved["projectId"], "project-charter-smoke")
            self.assertTrue(saved["charterDraftMode"])


class BridgePromptEvidenceTests(unittest.TestCase):
    def test_bridge_persists_and_waits_for_a_checkpoint_before_a_new_side_effect(self) -> None:
        with tempfile.TemporaryDirectory(prefix="scientia-checkpoint-") as temporary:
            root = Path(temporary)
            workspace = root / "workspace"
            home = root / "dsh-home"
            fake_package = root / "fake-package"
            workspace.mkdir()
            home.mkdir()
            fake_package.mkdir()
            (fake_package / "deepseek_harness.py").write_text(textwrap.dedent("""
                import json
                import threading
                from pathlib import Path
                from types import SimpleNamespace

                class Result:
                    session_id = "checkpoint-session"
                    finish_reason = "completed"
                    final_response = "The checked side effect completed."

                class Client:
                    def __init__(self):
                        self.requests = 0
                        self.answered = threading.Event()
                        self.response = None

                    def next_request(self):
                        if self.requests:
                            raise RuntimeError("no more checkpoint requests")
                        self.requests += 1
                        return SimpleNamespace(
                            id="approval-1",
                            method="approval/request",
                            payload={
                                "toolName": "file_write",
                                "callId": "call-1",
                                "reason": "Write report.md",
                            },
                        )

                    def respond(self, request_id, result):
                        self.response = {"requestId": request_id, **result}
                        self.answered.set()

                class DeepSeekHarness:
                    def __init__(self, **kwargs):
                        self.cwd = Path(kwargs["cwd"])
                        self.client = Client()

                    def __enter__(self):
                        return self

                    def __exit__(self, exc_type, exc, traceback):
                        return False

                    def run(self, prompt, session_id=None, on_notification=None):
                        if not self.client.answered.wait(10):
                            raise RuntimeError("approval decision was not received")
                        (self.cwd / ".science" / "checkpoint-result.json").write_text(
                            json.dumps(self.client.response),
                            encoding="utf-8",
                        )
                        return Result()
            """), encoding="utf-8")
            request = {
                "runId": "run-checkpoint",
                "conversationId": "conversation-checkpoint",
                "prompt": "Write the requested report.",
                "workspace": str(workspace),
                "dshHome": str(home),
                "patchPath": str(PATCH),
                "maxTokens": 4096,
                "modelRouting": {"provider": "local-provider", "model": "local-model", "mode": "auto"},
                "replayGuard": {"ledgerStatus": "uncertain", "receipts": []},
            }
            env = dict(os.environ)
            env["PYTHONPATH"] = str(fake_package) + os.pathsep + env.get("PYTHONPATH", "")
            env.pop("DEEPSEEK_API_KEY", None)
            process = subprocess.Popen(
                [sys.executable, str(BRIDGE)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                cwd=str(ROOT),
                env=env,
                bufsize=1,
            )
            self.addCleanup(lambda: process.kill() if process.poll() is None else None)
            messages: queue.Queue[dict] = queue.Queue()

            def read_events() -> None:
                assert process.stdout is not None
                for line in process.stdout:
                    if line.strip():
                        messages.put(json.loads(line))

            reader = threading.Thread(target=read_events, daemon=True)
            reader.start()
            assert process.stdin is not None
            process.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
            process.stdin.flush()

            checkpoint_event = None
            result = None
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and result is None:
                message = messages.get(timeout=max(0.1, deadline - time.monotonic()))
                if message.get("type") == "checkpoint":
                    checkpoint_event = message
                    process.stdin.write(json.dumps({
                        "type": "checkpoint-decision",
                        "runId": request["runId"],
                        "checkpointId": message["checkpoint"]["id"],
                        "decision": "allowed-once",
                        "rationale": "The output path is the intended report.",
                    }) + "\n")
                    process.stdin.flush()
                elif message.get("type") == "result":
                    result = message

            process.stdin.close()
            self.assertEqual(process.wait(timeout=10), 0)
            reader.join(timeout=2)
            if process.stdout is not None:
                process.stdout.close()
            if process.stderr is not None:
                process.stderr.close()
            self.assertIsNotNone(checkpoint_event)
            self.assertIsNotNone(result)
            self.assertEqual(
                checkpoint_event["checkpoint"]["trigger"],
                "The Science Agent requests file_write: Write report.md",
            )
            response = json.loads((workspace / ".science" / "checkpoint-result.json").read_text(encoding="utf-8"))
            self.assertEqual(response, {"requestId": "approval-1", "outcome": "allowed-once"})
            manifest = json.loads(next((workspace / ".science" / "runs").rglob("manifest.json")).read_text(encoding="utf-8"))
            self.assertEqual(manifest["checkpoint"]["decision"], "allowed-once")
            self.assertEqual(manifest["checkpoint"]["rationale"], "The output path is the intended report.")

    def test_checkpoint_gate_emits_the_request_and_waits_for_the_user_decision(self) -> None:
        emitted = []

        def emit_request(payload):
            emitted.append(payload)
            gate.resolve(payload["checkpoint"]["id"], "allowed-once", "The output path is expected.")

        gate = CheckpointGate(emit_request)
        outcome = gate.request("run-1", TOOL_CHECKPOINT)

        self.assertEqual(outcome, {"decision": "allowed-once", "rationale": "The output path is expected."})
        self.assertEqual(emitted, [{
            "type": "checkpoint",
            "runId": "run-1",
            "live": True,
            "checkpoint": TOOL_CHECKPOINT,
            "message": "Research Run is waiting for a durable Checkpoint.",
        }])

    def test_replayed_checkpoint_request_is_rejected_before_asking_the_user(self) -> None:
        responses = []
        persisted = []

        class Client:
            def respond(self, request_id, result):
                responses.append((request_id, result))

        incoming = SimpleNamespace(
            id="approval-1",
            method="approval/request",
            payload={"toolName": "file_write", "callId": "call-1"},
        )

        outcome = answer_checkpoint_request(
            Client(),
            {"receipts": [{"toolName": "file_write", "callId": "call-1", "status": "started"}]},
            incoming,
            lambda _message: None,
            lambda request, forced_decision=None: persisted.append((request, forced_decision)) or "allowed-once",
        )

        self.assertEqual(outcome, "rejected")
        self.assertEqual(responses, [("approval-1", {"outcome": "rejected"})])
        self.assertEqual(len(persisted), 1)
        self.assertEqual(persisted[0][1], "rejected")

    def test_new_checkpoint_request_is_decided_by_the_user(self) -> None:
        responses = []

        class Client:
            def respond(self, request_id, result):
                responses.append((request_id, result))

        incoming = SimpleNamespace(
            id="approval-2",
            method="approval/request",
            payload={"toolName": "file_write", "callId": "call-2", "reason": "Write report.md"},
        )

        outcome = answer_checkpoint_request(
            Client(),
            {"receipts": [{"toolName": "file_write", "callId": "call-1", "status": "started"}]},
            incoming,
            lambda _message: None,
            lambda request, forced_decision=None: "allowed-once" if request["callId"] == "call-2" else "rejected",
        )

        self.assertEqual(outcome, "allowed-once")
        self.assertEqual(responses, [("approval-2", {"outcome": "allowed-once"})])

    def test_checkpoint_persistence_failure_rejects_the_tool(self) -> None:
        responses = []

        class Client:
            def respond(self, request_id, result):
                responses.append((request_id, result))

        incoming = SimpleNamespace(
            id="approval-3",
            method="approval/request",
            payload={"toolName": "file_write", "callId": "call-3"},
        )

        def fail(_request, _forced_decision=None):
            raise OSError("manifest is not writable")

        outcome = answer_checkpoint_request(
            Client(),
            {},
            incoming,
            lambda _message: None,
            fail,
        )

        self.assertEqual(outcome, "rejected")
        self.assertEqual(responses, [("approval-3", {"outcome": "rejected"})])

    def test_tool_notifications_retain_call_identity_for_side_effect_receipts(self) -> None:
        notification = SimpleNamespace(
            method="session.event",
            payload={
                "event": {
                    "type": "tool/call",
                    "data": {"toolName": "file_write", "callId": "call-1"},
                },
            },
        )

        step = summarise_notification("run-1", notification)

        self.assertEqual(step["toolName"], "file_write")
        self.assertEqual(step["callId"], "call-1")
        self.assertEqual(step["toolEventType"], "tool/call")

    def test_stale_sources_do_not_forward_old_verified_claims(self) -> None:
        source = {
            "verificationState": "verified",
            "freshnessState": "stale",
            "contentHash": "a" * 64,
            "observedContentHash": "b" * 64,
            "metadata": {
                "verification": {
                    "locator": "line:1",
                    "quote": "Old quote.",
                    "claim": "Old claim.",
                    "contentHash": "a" * 64,
                },
            },
        }
        self.assertEqual(verified_claim_records(source), [])

    def test_only_claims_bound_to_the_current_hash_are_forwarded(self) -> None:
        source = {
            "verificationState": "verified",
            "freshnessState": "current",
            "contentHash": "a" * 64,
            "observedContentHash": "b" * 64,
            "metadata": {
                "verifications": [
                    {"locator": "line:1", "quote": "Old quote.", "claim": "Old claim.", "contentHash": "a" * 64},
                    {"locator": "line:2", "quote": "Current quote.", "claim": "Current claim.", "contentHash": "b" * 64},
                ],
            },
        }
        claims = verified_claim_records(source)
        self.assertEqual([claim["claim"] for claim in claims], ["Current claim."])


if __name__ == "__main__":
    unittest.main()
