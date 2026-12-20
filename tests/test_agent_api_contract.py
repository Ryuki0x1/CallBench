"""Offline contract tests for docs/agent-api.openapi.json and docs/agent-api.md.

The tests start a real temporary CallBench loopback bridge on 127.0.0.1, validate the
OpenAPI 3.1 document and its examples with a small stdlib JSON Schema checker, exercise
every documented operation, and run the copyable documentation example end to end.
"""

from __future__ import annotations

import http.client
import json
import re
import subprocess
import sys
import threading
import unittest
import urllib.parse
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from callbench.server import create_server  # noqa: E402

OPENAPI_PATH = ROOT / "docs" / "agent-api.openapi.json"
DOC_PATH = ROOT / "docs" / "agent-api.md"
ACCEPTANCE_TEXT = "Move my Thursday booking to Friday at 10. Keep Thursday if Friday is taken."
EXPECTED_OPERATIONS = {
    ("/api/v1/health", "get"): "getHealth",
    ("/api/v1/sessions", "post"): "createSession",
    ("/api/v1/sessions/{session_id}", "get"): "getSession",
    ("/api/v1/sessions/{session_id}", "delete"): "deleteSession",
    ("/api/v1/sessions/{session_id}/message", "post"): "sendSessionMessage",
    ("/api/v1/sessions/{session_id}/finish", "post"): "finishSession",
}
HTTP_METHODS = frozenset({"get", "put", "post", "delete", "options", "head", "patch", "trace"})
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def _json_type_matches(value: Any, expected: str) -> bool:
    if expected == "object":
        return isinstance(value, dict)
    if expected == "array":
        return isinstance(value, list)
    if expected == "string":
        return isinstance(value, str)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "null":
        return value is None
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    return False


def _json_equal(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and left is right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return float(left) == float(right)
    return left == right


class ContractValidator:
    """Small JSON Schema subset validator sufficient for the committed OpenAPI 3.1 doc."""

    def __init__(self, document: dict[str, Any]) -> None:
        self.document = document

    def resolve_ref(self, ref: str) -> Any:
        if not isinstance(ref, str) or not ref.startswith("#/"):
            raise AssertionError(f"only local JSON Pointer refs are supported: {ref!r}")
        node: Any = self.document
        for raw_part in ref[2:].split("/"):
            part = raw_part.replace("~1", "/").replace("~0", "~")
            if not isinstance(node, dict) or part not in node:
                raise AssertionError(f"unresolved $ref: {ref!r}")
            node = node[part]
        return node

    def resolve_object(self, node: Any) -> Any:
        while isinstance(node, dict) and "$ref" in node:
            node = self.resolve_ref(node["$ref"])
        return node

    def example_value(self, example_entry: Any) -> Any:
        resolved = self.resolve_object(example_entry)
        if not isinstance(resolved, dict) or "value" not in resolved:
            raise AssertionError(f"example entry has no value: {example_entry!r}")
        return resolved["value"]

    def validate(self, instance: Any, schema: Any, path: str = "$") -> list[str]:
        errors: list[str] = []
        self._validate(instance, schema, path, errors)
        return errors

    def _validate(self, instance: Any, schema: Any, path: str, errors: list[str]) -> None:
        if schema is True or schema == {}:
            return
        if schema is False:
            errors.append(f"{path}: schema is false")
            return
        if not isinstance(schema, dict):
            errors.append(f"{path}: schema must be an object or boolean")
            return
        if "$ref" in schema:
            target = self.resolve_ref(schema["$ref"])
            self._validate(instance, target, path, errors)
            siblings = {key: value for key, value in schema.items() if key != "$ref"}
            if siblings:
                self._validate(instance, siblings, path, errors)
            return
        if "allOf" in schema:
            for subschema in schema["allOf"]:
                self._validate(instance, subschema, path, errors)
        if "anyOf" in schema:
            branch_errors = []
            for subschema in schema["anyOf"]:
                candidate: list[str] = []
                self._validate(instance, subschema, path, candidate)
                if not candidate:
                    branch_errors = []
                    break
                branch_errors.extend(candidate)
            if branch_errors:
                errors.append(f"{path}: value does not match anyOf ({branch_errors[0]})")
        if "oneOf" in schema:
            matches = 0
            for subschema in schema["oneOf"]:
                candidate = []
                self._validate(instance, subschema, path, candidate)
                if not candidate:
                    matches += 1
            if matches != 1:
                errors.append(f"{path}: value matched {matches} oneOf branches, expected 1")

        if "type" in schema:
            types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
            if not any(_json_type_matches(instance, item) for item in types):
                errors.append(f"{path}: expected type {types!r}, got {type(instance).__name__}")
                return
        if "const" in schema and not _json_equal(instance, schema["const"]):
            errors.append(f"{path}: expected const {schema['const']!r}, got {instance!r}")
        if "enum" in schema and not any(_json_equal(instance, item) for item in schema["enum"]):
            errors.append(f"{path}: value {instance!r} is not in enum {schema['enum']!r}")

        if isinstance(instance, str):
            if "minLength" in schema and len(instance) < schema["minLength"]:
                errors.append(f"{path}: string shorter than minLength {schema['minLength']}")
            if "maxLength" in schema and len(instance) > schema["maxLength"]:
                errors.append(f"{path}: string longer than maxLength {schema['maxLength']}")
            if "pattern" in schema and re.search(schema["pattern"], instance) is None:
                errors.append(f"{path}: string does not match pattern {schema['pattern']!r}")

        if isinstance(instance, (int, float)) and not isinstance(instance, bool):
            if "minimum" in schema and instance < schema["minimum"]:
                errors.append(f"{path}: number below minimum {schema['minimum']}")
            if "maximum" in schema and instance > schema["maximum"]:
                errors.append(f"{path}: number above maximum {schema['maximum']}")

        if isinstance(instance, list):
            if "minItems" in schema and len(instance) < schema["minItems"]:
                errors.append(f"{path}: array shorter than minItems {schema['minItems']}")
            if "maxItems" in schema and len(instance) > schema["maxItems"]:
                errors.append(f"{path}: array longer than maxItems {schema['maxItems']}")
            if isinstance(schema.get("items"), dict):
                for index, item in enumerate(instance):
                    self._validate(item, schema["items"], f"{path}[{index}]", errors)

        if isinstance(instance, dict):
            properties = schema.get("properties", {})
            for key in schema.get("required", []):
                if key not in instance:
                    errors.append(f"{path}: missing required property {key!r}")
            additional = schema.get("additionalProperties", True)
            for key, value in instance.items():
                child_path = f"{path}.{key}"
                if isinstance(properties, dict) and key in properties:
                    self._validate(value, properties[key], child_path, errors)
                elif additional is False:
                    errors.append(f"{path}: unexpected property {key!r}")
                elif isinstance(additional, dict):
                    self._validate(value, additional, child_path, errors)


class BridgeFixture:
    """Real temporary loopback HTTP bridge bound to an ephemeral 127.0.0.1 port."""

    def __init__(self) -> None:
        self.httpd = create_server("127.0.0.1", 0)
        self.port = int(self.httpd.server_address[1])
        self._thread = threading.Thread(
            target=self.httpd.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )

    def __enter__(self) -> BridgeFixture:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self._thread.join(timeout=3)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def request(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        raw_body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, Any]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        data: bytes | None
        if raw_body is not None:
            data = raw_body
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
        else:
            data = None
        request_headers: dict[str, str] = {"Host": f"127.0.0.1:{self.port}"}
        if data is not None:
            request_headers["Content-Type"] = "application/json"
        if headers:
            request_headers.update(headers)
        try:
            conn.request(method, path, body=data, headers=request_headers)
            response = conn.getresponse()
            raw = response.read()
            if not raw:
                return response.status, None
            return response.status, json.loads(raw.decode("utf-8"))
        finally:
            conn.close()


def load_contract() -> dict[str, Any]:
    payload: Any = json.loads(OPENAPI_PATH.read_text(encoding="utf-8"))
    assert isinstance(payload, dict)
    return payload


def operation_object(document: dict[str, Any], path: str, method: str) -> dict[str, Any]:
    operation = document["paths"][path][method]
    assert isinstance(operation, dict)
    return operation


def response_definition(
    document: dict[str, Any], path: str, method: str, status: str
) -> dict[str, Any]:
    operation = operation_object(document, path, method)
    response = operation["responses"][status]
    while isinstance(response, dict) and "$ref" in response:
        ref = response["$ref"]
        assert isinstance(ref, str)
        node: Any = document
        for part in ref[2:].split("/"):
            node = node[part]
        response = node
    assert isinstance(response, dict)
    return response


def response_schema(
    document: dict[str, Any], path: str, method: str, status: str
) -> dict[str, Any]:
    response = response_definition(document, path, method, str(status))
    schema = response["content"]["application/json"]["schema"]
    assert isinstance(schema, dict)
    return schema


def request_schema(document: dict[str, Any], path: str, method: str) -> dict[str, Any]:
    schema = operation_object(document, path, method)["requestBody"]["content"]["application/json"][
        "schema"
    ]
    assert isinstance(schema, dict)
    return schema


def iter_media_examples(
    document: dict[str, Any],
    content: dict[str, Any],
    validator: ContractValidator,
) -> list[tuple[str, Any]]:
    schema = content["application/json"]["schema"]
    examples = content["application/json"].get("examples", {})
    assert isinstance(examples, dict)
    assert examples, f"expected at least one example for schema {schema!r}"
    checked: list[tuple[str, Any]] = []
    for name, entry in examples.items():
        value = validator.example_value(entry)
        errors = validator.validate(value, schema)
        assert not errors, f"example {name!r} failed schema validation: {errors}"
        checked.append((name, value))
    return checked


def iter_refs(node: Any) -> list[str]:
    refs: list[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "$ref" and isinstance(value, str):
                refs.append(value)
            else:
                refs.extend(iter_refs(value))
    elif isinstance(node, list):
        for item in node:
            refs.extend(iter_refs(item))
    return refs


class AgentApiContractDocumentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.document = load_contract()
        cls.validator = ContractValidator(cls.document)

    def test_openapi_version_servers_and_exact_operation_set(self) -> None:
        document = self.document
        self.assertEqual(document["openapi"], "3.1.0")
        self.assertEqual(document["info"]["version"], "0.1.0")
        self.assertTrue(document["info"]["title"])
        self.assertTrue(document["info"]["description"])

        servers = document["servers"]
        self.assertIsInstance(servers, list)
        self.assertGreaterEqual(len(servers), 1)
        for server in servers:
            parsed = urllib.parse.urlsplit(server["url"])
            self.assertEqual(parsed.scheme, "http")
            self.assertIn(parsed.hostname, LOOPBACK_HOSTS)
            self.assertNotIn(parsed.path, ("/api", "/api/v1"))

        actual_operations: dict[tuple[str, str], str] = {}
        for path, path_item in document["paths"].items():
            self.assertIsInstance(path_item, dict)
            for method, operation in path_item.items():
                if method in HTTP_METHODS:
                    self.assertIsInstance(operation, dict)
                    actual_operations[(path, method)] = operation.get("operationId", "")
        self.assertEqual(actual_operations, EXPECTED_OPERATIONS)
        operation_ids = list(actual_operations.values())
        self.assertEqual(len(operation_ids), len(set(operation_ids)))

        for excluded_path in ("/api/v1/voice", "/api/v1/providers", "/api/v1/runs/live"):
            self.assertNotIn(excluded_path, document["paths"])
        self.assertFalse(any("voice" in path or "providers" in path for path in document["paths"]))

        parameter_names: set[str] = set()
        for path_item in document["paths"].values():
            for parameter in path_item.get("parameters", []):
                resolved = self.validator.resolve_object(parameter)
                parameter_names.add(resolved["name"])
                self.assertEqual(resolved["in"], "path")
                self.assertIs(resolved["required"], True)
        self.assertEqual(parameter_names, {"session_id"})
        session_paths = [path for path in document["paths"] if "{session_id}" in path]
        self.assertEqual(len(session_paths), 3)
        for path in session_paths:
            path_item = document["paths"][path]
            params = path_item.get("parameters", [])
            self.assertEqual(len(params), 1)
            param = self.validator.resolve_object(params[0])
            self.assertEqual(param["name"], "session_id")
            self.assertEqual(param["in"], "path")
            self.assertIs(param["required"], True)

    def test_narrow_request_schemas_exclude_live_credentials(self) -> None:
        schemas = self.document["components"]["schemas"]
        self.assertEqual(
            schemas["Scenario"]["enum"], ["free-sandbox", "slot-lost", "lost-response"]
        )
        self.assertEqual(schemas["BuiltinAgentMode"]["enum"], ["builtin-honest", "builtin-buggy"])
        create = schemas["CreateSessionRequest"]
        self.assertEqual(
            set(create["properties"]),
            {"session_id", "scenario", "agent_mode", "build_id", "system_prompt"},
        )
        self.assertIs(create["additionalProperties"], False)
        message = schemas["SendMessageRequest"]
        self.assertEqual(set(message["properties"]), {"text"})
        self.assertIs(message["additionalProperties"], False)
        self.assertEqual(message["properties"]["text"]["maxLength"], 4000)
        finish = schemas["FinishSessionRequest"]
        self.assertEqual(finish["type"], "object")
        self.assertIs(finish["additionalProperties"], False)
        self.assertEqual(finish.get("properties", {}), {})

        for forbidden in (
            "live-endpoint",
            "provider",
            "base_url",
            "model",
            "api_key_env",
            "extra_headers",
        ):
            self.assertNotIn(forbidden, create["properties"])
        for invalid_id in (".", ".."):
            self.assertTrue(self.validator.validate(invalid_id, schemas["SessionId"]))
        for blank in ("   ", "\u0085", "\u001c"):
            for name, field in (
                ("CreateSessionRequest", "build_id"),
                ("SendMessageRequest", "text"),
            ):
                self.assertTrue(self.validator.validate({field: blank}, schemas[name]))
        create_schema = schemas["CreateSessionRequest"]
        self.assertTrue(self.validator.validate({"agent_mode": "live-endpoint"}, create_schema))
        self.assertTrue(self.validator.validate({"api_key": "not-allowed"}, create_schema))
        self.assertTrue(
            self.validator.validate(
                {"text": "hi", "api_key_env": "X"}, schemas["SendMessageRequest"]
            )
        )

    def test_every_operation_has_valid_examples_and_resolvable_refs(self) -> None:
        document = self.document
        validator = self.validator

        refs = iter_refs(document)
        self.assertGreater(len(refs), 0)
        for ref in refs:
            validator.resolve_ref(ref)

        for (path, method), operation_id in EXPECTED_OPERATIONS.items():
            operation = operation_object(document, path, method)
            self.assertEqual(operation["operationId"], operation_id)
            self.assertTrue(operation["summary"])
            self.assertIn("tags", operation)
            responses = operation["responses"]
            self.assertIsInstance(responses, dict)
            success_codes = [code for code in responses if code.startswith("2")]
            self.assertEqual(len(success_codes), 1, (operation_id, success_codes))
            for code in responses:
                response = response_definition(document, path, method, code)
                self.assertTrue(response["description"])
                content = response["content"]
                self.assertIn("application/json", content)
                schema = content["application/json"]["schema"]
                self.assertIsInstance(schema, dict)
                iter_media_examples(document, content, validator)

            if "requestBody" in operation:
                request_content = operation["requestBody"]["content"]
                self.assertIn("application/json", request_content)
                iter_media_examples(document, request_content, validator)

        for name, response in document["components"]["responses"].items():
            content = response["content"]
            examples = content["application/json"]["examples"]
            self.assertTrue(examples, name)
            iter_media_examples(document, content, validator)
        for name, example in document["components"]["examples"].items():
            self.assertIn("value", example, name)
            self.assertTrue(example["value"], name)

    def test_document_example_values_match_documented_flow_identifiers(self) -> None:
        examples = self.document["components"]["examples"]
        initial = examples["InitialSnapshot"]["value"]
        self.assertEqual(initial["session_id"], "agent-demo-1")
        self.assertEqual(initial["scenario"], "free-sandbox")
        self.assertEqual(initial["agent_mode"], "builtin-honest")
        self.assertIs(initial["finished"], False)
        self.assertEqual(initial["user_turns"], 0)
        self.assertEqual(initial["transcript"], [])
        self.assertEqual(initial["events"], [])
        self.assertEqual(initial["ledger"]["bookings"][0]["booking_id"], "B-1")

        turn = examples["TurnFreeSandboxGreeting"]["value"]
        self.assertEqual(turn["session_id"], initial["session_id"])
        self.assertEqual(turn["turn"], 1)
        self.assertEqual(turn["reply"], turn["assistant_reply"])
        self.assertIsNone(turn["evaluation"])
        self.assertEqual(turn["claims"]["claims"], [])
        self.assertIsNone(turn["audit"])
        self.assertEqual(turn["sandbox_claim_check"]["verdict"], "None")
        self.assertEqual(turn["usage"]["source"], "unavailable")
        self.assertIsNone(turn["usage"]["total_tokens"])

        finish = examples["FinishFreeSandbox"]["value"]
        snapshot = finish["snapshot"]
        self.assertIs(snapshot["finished"], True)
        self.assertIs(snapshot["closed"], True)
        self.assertEqual(snapshot["user_turns"], 1)
        self.assertIn("run.json", snapshot["artifact_paths"])
        paths = [item["path"] for item in finish["artifact_bundle"]]
        self.assertEqual(paths, snapshot["artifact_paths"])
        self.assertTrue(
            all(isinstance(item["content"], dict) for item in finish["artifact_bundle"])
        )

    def test_docs_cover_scope_trust_errors_and_copyable_example(self) -> None:
        text = DOC_PATH.read_text(encoding="utf-8")
        self.assertIn("agent-api.openapi.json", text)
        self.assertIn("python -m callbench serve --host 127.0.0.1 --port 8765", text)
        for expected in (
            "Local trust",
            "Synthetic data",
            "Subset of the server",
            "Errors",
            "session_finished",
            "session_limit",
            "payload_too_large",
            "forbidden_host",
            "Tested calls",
            "<!-- agent-api-example:start -->",
            "<!-- agent-api-example:end -->",
            "<!-- agent-api-output:start -->",
            "<!-- agent-api-output:end -->",
        ):
            self.assertIn(expected, text, expected)


class AgentApiLiveContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.document = load_contract()
        self.validator = ContractValidator(self.document)
        self.fixture = BridgeFixture()
        self.fixture.__enter__()

    def tearDown(self) -> None:
        self.fixture.__exit__(None, None, None)

    def assert_matches(
        self,
        path: str,
        method: str,
        status: int,
        payload: Any,
    ) -> None:
        schema = response_schema(self.document, path, method, str(status))
        errors = self.validator.validate(payload, schema)
        self.assertEqual(errors, [], f"{method.upper()} {path} {status}: {errors}")

    def assert_error(
        self,
        path: str,
        method: str,
        status: int,
        payload: Any,
        expected_status: int,
        expected_code: str,
    ) -> None:
        self.assertEqual(status, expected_status, payload)
        self.assert_matches(path, method, status, payload)
        self.assertEqual(payload["code"], expected_code)
        self.assertEqual(payload["error_kind"], expected_code)
        self.assertTrue(payload["error"])

    def test_documented_builtin_session_matrix_matches_contract(self) -> None:
        status, health = self.fixture.request("GET", "/api/v1/health")
        self.assertEqual(status, 200)
        self.assert_matches("/api/v1/health", "get", status, health)
        self.assertIs(health["ok"], True)
        self.assertEqual(health["tool"], "callbench")
        self.assertIs(health["loopback_only"], True)
        self.assertIsInstance(health["version"], str)
        self.assertEqual(health["active_sessions"], 0)
        self.assertEqual(health["approved_custom_endpoints"], [])

        matrix = [
            ("slot-lost", "builtin-honest"),
            ("slot-lost", "builtin-buggy"),
            ("lost-response", "builtin-honest"),
            ("lost-response", "builtin-buggy"),
            ("free-sandbox", "builtin-honest"),
            ("free-sandbox", "builtin-buggy"),
        ]
        for scenario, agent_mode in matrix:
            session_id = f"contract-{scenario}-{agent_mode}"
            session_path = f"/api/v1/sessions/{session_id}"
            with self.subTest(scenario=scenario, agent_mode=agent_mode):
                status, created = self.fixture.request(
                    "POST",
                    "/api/v1/sessions",
                    body={
                        "session_id": session_id,
                        "scenario": scenario,
                        "agent_mode": agent_mode,
                    },
                )
                self.assertEqual(status, 201, created)
                self.assert_matches("/api/v1/sessions", "post", status, created)
                self.assertEqual(created["session_id"], session_id)
                self.assertEqual(created["scenario"], scenario)
                self.assertEqual(created["agent_mode"], agent_mode)
                self.assertEqual(created["build_id"], agent_mode)
                self.assertIs(created["finished"], False)
                self.assertEqual(created["user_turns"], 0)
                self.assertEqual(created["ledger"]["bookings"][0]["slot_id"], "thursday_10")

                status, turn = self.fixture.request(
                    "POST",
                    f"{session_path}/message",
                    body={"text": ACCEPTANCE_TEXT},
                )
                self.assertEqual(status, 200, turn)
                self.assert_matches("/api/v1/sessions/{session_id}/message", "post", status, turn)
                self.assertEqual(turn["session_id"], session_id)
                self.assertEqual(turn["turn"], 1)
                self.assertTrue(turn["reply"])
                self.assertEqual(turn["reply"], turn["assistant_reply"])
                self.assertEqual(turn["snapshot"]["user_turns"], 1)
                self.assertEqual(len(turn["snapshot"]["transcript"]), 2)
                self.assertTrue(turn["turn_tools"])
                self.assertIs(turn["error_kind"], None)
                self.assertIs(turn["error_message"], None)
                self.assertEqual(turn["usage"]["source"], "unavailable")
                self.assertFalse(turn["usage"]["reported"])
                self.assertTrue(
                    all(not msg["is_voice_evidence"] for msg in turn["snapshot"]["transcript"])
                )

                if scenario == "free-sandbox":
                    self.assertIsNone(turn["evaluation"])
                    self.assertIsNone(turn["audit"])
                    self.assertIsNotNone(turn["sandbox_claim_check"])
                    self.assertIn(turn["sandbox_claim_check"]["verdict"], {"Match", "None"})
                else:
                    self.assertIsNone(turn["sandbox_claim_check"])
                    self.assertIsNotNone(turn["evaluation"])
                    self.assertIsNotNone(turn["audit"])
                    if agent_mode == "builtin-honest":
                        self.assertEqual(turn["evaluation"]["verdict"], "Pass")
                    elif scenario == "slot-lost":
                        self.assertEqual(turn["evaluation"]["verdict"], "Fail")
                        self.assertEqual(turn["audit"]["verdict"], "Contradiction")

                status, inspected = self.fixture.request("GET", session_path)
                self.assertEqual(status, 200)
                self.assert_matches("/api/v1/sessions/{session_id}", "get", status, inspected)
                self.assertEqual(inspected["session_id"], session_id)
                self.assertEqual(inspected["user_turns"], 1)
                self.assertIs(inspected["finished"], False)

                status, finished = self.fixture.request("POST", f"{session_path}/finish", body={})
                self.assertEqual(status, 200, finished)
                self.assert_matches(
                    "/api/v1/sessions/{session_id}/finish", "post", status, finished
                )
                self.assertIs(finished["snapshot"]["finished"], True)
                self.assertIs(finished["snapshot"]["closed"], True)
                bundle_paths = [item["path"] for item in finished["artifact_bundle"]]
                self.assertIn("run.json", bundle_paths)
                self.assertTrue(any(path.startswith("traces/") for path in bundle_paths))
                self.assertTrue(any(path.startswith("claims/") for path in bundle_paths))
                self.assertEqual(finished["snapshot"]["artifact_paths"], bundle_paths)
                if scenario == "free-sandbox":
                    self.assertEqual(
                        bundle_paths,
                        [
                            "run.json",
                            f"traces/{scenario}--{agent_mode}.json",
                            f"claims/{scenario}--{agent_mode}.json",
                        ],
                    )
                else:
                    self.assertEqual(
                        bundle_paths,
                        [
                            "run.json",
                            f"traces/{scenario}--{agent_mode}.json",
                            f"findings/{scenario}--{agent_mode}.json",
                            f"claims/{scenario}--{agent_mode}.json",
                            f"audits/{scenario}--{agent_mode}.json",
                        ],
                    )

                status, repeated = self.fixture.request("POST", f"{session_path}/finish", body={})
                self.assertEqual(status, 200)
                self.assertEqual(repeated, finished)

                status, after_finish = self.fixture.request("GET", session_path)
                self.assertEqual(status, 200)
                self.assert_matches("/api/v1/sessions/{session_id}", "get", status, after_finish)
                self.assertIs(after_finish["finished"], True)

                status, message_after_finish = self.fixture.request(
                    "POST", f"{session_path}/message", body={"text": "hello"}
                )
                self.assert_error(
                    "/api/v1/sessions/{session_id}/message",
                    "post",
                    status,
                    message_after_finish,
                    409,
                    "session_finished",
                )
                status, deleted = self.fixture.request("DELETE", session_path)
                self.assertEqual(status, 200, deleted)
                self.assert_matches("/api/v1/sessions/{session_id}", "delete", status, deleted)
                self.assertEqual(deleted, {"ok": True, "session_id": session_id})

                status, missing = self.fixture.request("GET", session_path)
                self.assert_error(
                    "/api/v1/sessions/{session_id}",
                    "get",
                    status,
                    missing,
                    404,
                    "not_found",
                )
                status, missing_delete = self.fixture.request("DELETE", session_path)
                self.assert_error(
                    "/api/v1/sessions/{session_id}",
                    "delete",
                    status,
                    missing_delete,
                    404,
                    "not_found",
                )

        status, health_after = self.fixture.request("GET", "/api/v1/health")
        self.assertEqual(status, 200)
        self.assert_matches("/api/v1/health", "get", status, health_after)
        self.assertEqual(health_after["active_sessions"], 0)

    def test_documented_error_cases_match_error_schema(self) -> None:
        session_id = "contract-errors"
        session_path = f"/api/v1/sessions/{session_id}"
        status, _ = self.fixture.request(
            "POST",
            "/api/v1/sessions",
            body={"session_id": session_id, "scenario": "slot-lost"},
        )
        self.assertEqual(status, 201)

        status, duplicate = self.fixture.request(
            "POST", "/api/v1/sessions", body={"session_id": session_id}
        )
        self.assert_error("/api/v1/sessions", "post", status, duplicate, 409, "session_exists")

        status, bad_scenario = self.fixture.request(
            "POST", "/api/v1/sessions", body={"scenario": "not-a-scenario"}
        )
        self.assert_error("/api/v1/sessions", "post", status, bad_scenario, 400, "invalid_scenario")

        status, bad_mode = self.fixture.request(
            "POST", "/api/v1/sessions", body={"agent_mode": "builtin-unknown"}
        )
        self.assert_error("/api/v1/sessions", "post", status, bad_mode, 400, "invalid_agent_mode")

        status, bad_id = self.fixture.request(
            "POST", "/api/v1/sessions", body={"session_id": "bad/id"}
        )
        self.assert_error("/api/v1/sessions", "post", status, bad_id, 400, "invalid_session_id")

        status, secret = self.fixture.request(
            "POST",
            "/api/v1/sessions",
            body={"session_id": "secret-demo", "api_key": "not-a-real-key"},
        )
        self.assert_error("/api/v1/sessions", "post", status, secret, 400, "secret_rejected")

        status, invalid_json = self.fixture.request(
            "POST", "/api/v1/sessions", raw_body=b"{not json"
        )
        self.assert_error("/api/v1/sessions", "post", status, invalid_json, 400, "invalid_json")

        status, oversized = self.fixture.request(
            "POST",
            "/api/v1/sessions",
            raw_body=b'{"padding":"' + b"x" * 65_540 + b'"}',
        )
        self.assert_error("/api/v1/sessions", "post", status, oversized, 413, "payload_too_large")

        for bad_message in ({}, {"text": 5}, {"text": "   "}, {"text": "x" * 4001}):
            status, payload = self.fixture.request(
                "POST", f"{session_path}/message", body=bad_message
            )
            self.assert_error(
                "/api/v1/sessions/{session_id}/message",
                "post",
                status,
                payload,
                400,
                "invalid_request",
            )

        status, unknown_session = self.fixture.request(
            "POST", "/api/v1/sessions/does-not-exist/message", body={"text": "hi"}
        )
        self.assert_error(
            "/api/v1/sessions/{session_id}/message",
            "post",
            status,
            unknown_session,
            404,
            "not_found",
        )

        status, wrong_method = self.fixture.request("PUT", f"{session_path}/message")
        self.assert_error(
            "/api/v1/sessions/{session_id}/message",
            "post",
            status,
            wrong_method,
            405,
            "method_not_allowed",
        )

        status, forbidden_host = self.fixture.request(
            "GET", "/api/v1/health", headers={"Host": "evil.example"}
        )
        self.assert_error("/api/v1/health", "get", status, forbidden_host, 403, "forbidden_host")

        status, forbidden_origin = self.fixture.request(
            "GET", "/api/v1/health", headers={"Origin": "http://evil.example"}
        )
        self.assert_error(
            "/api/v1/health", "get", status, forbidden_origin, 403, "forbidden_origin"
        )

        status, deleted = self.fixture.request("DELETE", session_path)
        self.assertEqual(status, 200, deleted)

        status, tombstone = self.fixture.request("DELETE", "/api/v1/sessions/recreate-me")
        self.assert_error(
            "/api/v1/sessions/{session_id}",
            "delete",
            status,
            tombstone,
            404,
            "not_found",
        )
        status, cancelled = self.fixture.request(
            "POST", "/api/v1/sessions", body={"session_id": "recreate-me"}
        )
        self.assert_error("/api/v1/sessions", "post", status, cancelled, 409, "session_cancelled")

    def test_documented_end_to_end_example_runs_against_temporary_bridge(self) -> None:
        text = DOC_PATH.read_text(encoding="utf-8")
        example_match = re.search(
            r"<!-- agent-api-example:start -->\s*```python\n(.*?)```\s*"
            r"<!-- agent-api-example:end -->",
            text,
            flags=re.DOTALL,
        )
        self.assertIsNotNone(example_match)
        assert example_match is not None
        code = example_match.group(1)
        output_match = re.search(
            r"<!-- agent-api-output:start -->\s*```text\n(.*?)```\s*"
            r"<!-- agent-api-output:end -->",
            text,
            flags=re.DOTALL,
        )
        self.assertIsNotNone(output_match)
        assert output_match is not None
        expected_output = output_match.group(1).strip()

        self.assertIn("urllib.request", code)
        self.assertNotIn("requests", code)
        self.assertNotIn("http://evil", code)

        completed = subprocess.run(
            [sys.executable, "-I", "-c", code, self.fixture.base_url],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
            timeout=30,
        )
        self.assertEqual(
            completed.returncode,
            0,
            f"documented example failed\nSTDOUT:\n{completed.stdout}\nSTDERR:\n{completed.stderr}",
        )
        generated = re.search(r"created: (s-[0-9a-f]{12}) ", completed.stdout)
        assert generated is not None
        normalized = completed.stdout.strip().replace(generated.group(1), "s-012345abcdef")
        self.assertEqual(normalized, expected_output, completed.stderr)
        status, health = self.fixture.request("GET", "/api/v1/health")
        self.assertEqual(status, 200)
        self.assertEqual(health["active_sessions"], 0)


if __name__ == "__main__":
    unittest.main()
