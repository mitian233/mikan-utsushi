import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from scripts.ingest_rinze import json_bytes, sha256
from scripts.upload_rinze import Cloudflare, load_export, upload


class RinzeUploadTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.state = self.base / "state.json"
        self.path = self.base / "manifest.json"
        self.records = [{"id": "ep:one", "text": "Example", "metadata": {"kind": "episode"}}]
        self.export(self.records)
        self.client = Mock()
        self.client.target = {"account": "a" * 32, "index": "test-index"}
        self.client.embed.return_value = [[0.1] * 1024]
        self.client.upsert.return_value = "mutation-1"

    def export(self, records):
        data = b"".join(json_bytes(record) + b"\n" for record in records)
        digest = sha256(data)
        filename = f"corpus-{digest}.ndjson"
        (self.base / filename).write_bytes(data)
        self.path.write_text(json.dumps(dict(
            input_sha256=digest, data_file=filename, schema_version=1,
            model="@cf/baai/bge-m3", dimensions=1024, metric="cosine",
            records={record["id"]: sha256(json_bytes(record)) for record in records},
        )))

    def test_bad_manifest_or_corpus_rejected(self):
        manifest = json.loads(self.path.read_text())
        (self.base / manifest["data_file"]).write_text("tampered")
        with self.assertRaisesRegex(ValueError, "digest"):
            load_export(self.path)

    def test_resume_upload_uses_cached_vectors_and_updates_changed_records(self):
        records, fingerprints = load_export(self.path)
        self.client.upsert.side_effect = [ValueError("unavailable"), "mutation-2", "mutation-3"]
        with self.assertRaises(ValueError):
            upload(self.client, records, fingerprints, self.state, 8, 1)
        self.client.embed.assert_called_once_with(["Example"])
        self.assertEqual(upload(self.client, records, fingerprints, self.state, 8, 1)["remaining"], 0)
        self.client.embed.assert_called_once()
        upload(self.client, records, fingerprints, self.state, 8, 1)
        self.assertEqual(self.client.upsert.call_count, 2)
        self.export([{**self.records[0], "text": "Updated"}])
        records, fingerprints = load_export(self.path)
        upload(self.client, records, fingerprints, self.state, 8, 1)
        self.client.embed.assert_called_with(["Updated"])

    def test_bad_embedding_never_reaches_index_and_target_is_pinned(self):
        records, fingerprints = load_export(self.path)
        self.client.embed.return_value = [[float("nan")] * 1024]
        with self.assertRaisesRegex(ValueError, "embedding"):
            upload(self.client, records, fingerprints, self.state, 8, 1)
        self.client.upsert.assert_not_called()
        self.client.target = {"account": "a" * 32, "index": "other-index"}
        with self.assertRaisesRegex(ValueError, "destination"):
            upload(self.client, records, fingerprints, self.state, 8, 1)

    def test_http_contract_uses_json_embeddings_and_multipart_ndjson_upserts(self):
        client = Cloudflare("a" * 32, "test-index", "test-ai", "test-vector")
        client.request = Mock(side_effect=[{"data": [[0.1] * 1024]}, {"mutationId": "mutation-1"}])
        client.embed(["Example"])
        self.assertEqual(client.upsert(b'{"id":"one"}\n'), "mutation-1")
        embed, upsert = [entry.args for entry in client.request.call_args_list]
        self.assertEqual(embed, ("/ai/run/@cf/baai/bge-m3", b'{"text":["Example"]}', "application/json", "test-ai"))
        route, body, content_type, token = upsert
        self.assertEqual(route, "/vectorize/v2/indexes/test-index/upsert")
        self.assertEqual(token, "test-vector")
        self.assertTrue(content_type.startswith("multipart/form-data; boundary="))
        boundary = content_type.split("boundary=", 1)[1].encode()
        self.assertTrue(body.startswith(b"--" + boundary + b"\r\n"))
        self.assertIn(b'Content-Disposition: form-data; name="vectors"; filename="vectors.ndjson"\r\n', body)
        self.assertIn(b'Content-Type: application/x-ndjson\r\n\r\n{"id":"one"}\n', body)
        self.assertTrue(body.endswith(b"\r\n--" + boundary + b"--\r\n"))


if __name__ == "__main__":
    unittest.main()
