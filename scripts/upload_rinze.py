#!/usr/bin/env python3
"""Verify a local corpus manifest and optionally embed and upsert it."""

import argparse
import fcntl
import json
import os
import re
import secrets
import sys
import urllib.error
import urllib.request
from pathlib import Path

if __package__:
    from .ingest_rinze import DIMENSIONS, MAX_METADATA_BYTES, MODEL, json_bytes, sha256, write_private_file
else:
    from ingest_rinze import DIMENSIONS, MAX_METADATA_BYTES, MODEL, json_bytes, sha256, write_private_file

API_ROOT = "https://api.cloudflare.com/client/v4/accounts"
MAX_RESPONSE_BYTES = 4 * 1024 * 1024


def load_export(manifest_path: Path) -> tuple[list[dict], dict[str, str]]:
    manifest = json.loads(manifest_path.read_bytes())
    identity = manifest.get("schema_version"), manifest.get("model"), manifest.get("dimensions"), manifest.get("metric")
    if identity != (1, MODEL, DIMENSIONS, "cosine"):
        raise ValueError("unsupported corpus manifest")
    digest = manifest.get("input_sha256", "")
    filename = f"corpus-{digest}.ndjson"
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest) or manifest.get("data_file") != filename:
        raise ValueError("invalid corpus digest or filename")
    data = manifest_path.with_name(filename).read_bytes()
    if sha256(data) != digest:
        raise ValueError("corpus file digest mismatch")
    records = []
    fingerprints = {}
    for line in data.splitlines():
        record = json.loads(line)
        if not isinstance(record, dict) or set(record) != {"id", "text", "metadata"}:
            raise ValueError("invalid corpus record")
        identifier, text, metadata = record["id"], record["text"], record["metadata"]
        if not isinstance(identifier, str) or not re.fullmatch(r"(ep|st):[A-Za-z0-9_-]{1,61}", identifier):
            raise ValueError("invalid corpus vector ID")
        if identifier in fingerprints:
            raise ValueError("duplicate corpus vector ID")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("missing corpus input text")
        kind = "episode" if identifier.startswith("ep:") else "style"
        if not isinstance(metadata, dict) or metadata.get("kind") != kind or len(json_bytes(metadata)) > MAX_METADATA_BYTES:
            raise ValueError("invalid corpus metadata")
        records.append(record)
        fingerprints[identifier] = sha256(json_bytes(record))
    if fingerprints != manifest["records"]:
        raise ValueError("corpus record fingerprints do not match the manifest")
    return records, fingerprints


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Cloudflare:
    def __init__(self, account: str, index: str, ai_token: str, vector_token: str):
        if not re.fullmatch(r"[0-9a-f]{32}", account) or not re.fullmatch(r"[a-z0-9_-]{1,64}", index):
            raise ValueError("invalid Cloudflare account ID or Vectorize index name")
        self.target = dict(account=account, index=index, model=MODEL, dimensions=DIMENSIONS, metric="cosine")
        self.ai_token = ai_token
        self.vector_token = vector_token
        self.opener = urllib.request.build_opener(NoRedirect)

    def request(self, route: str, body: bytes, content_type: str, token: str) -> dict:
        request = urllib.request.Request(
            f'{API_ROOT}/{self.target["account"]}{route}', method="POST", data=body,
            headers={"Authorization": f"Bearer {token}", "Content-Type": content_type},
        )
        try:
            with self.opener.open(request, timeout=45) as response:
                raw = response.read(MAX_RESPONSE_BYTES + 1)
        except urllib.error.HTTPError as error:
            error.close()
            raise ValueError(f"Cloudflare request failed (HTTP {error.code})") from None
        except OSError:
            raise ValueError("Cloudflare request was interrupted or timed out") from None
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError("Cloudflare response exceeds the byte limit")
        try:
            envelope = json.loads(raw)
        except (ValueError, UnicodeError):
            raise ValueError("Cloudflare returned invalid JSON") from None
        if not isinstance(envelope, dict) or envelope.get("success") is not True or not isinstance(envelope.get("result"), dict):
            raise ValueError("Cloudflare did not accept the request")
        return envelope["result"]

    def embed(self, texts: list[str]):
        return self.request(f"/ai/run/{MODEL}", json_bytes({"text": texts}), "application/json", self.ai_token).get("data")

    def upsert(self, body: bytes) -> str:
        route = f'/vectorize/v2/indexes/{self.target["index"]}/upsert'
        boundary = f"mikan-{secrets.token_hex(18)}"
        prefix = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="vectors"; filename="vectors.ndjson"\r\n'
            "Content-Type: application/x-ndjson\r\n\r\n"
        ).encode("ascii")
        suffix = f"\r\n--{boundary}--\r\n".encode("ascii")
        content_type = f"multipart/form-data; boundary={boundary}"
        mutation = self.request(route, prefix + body + suffix, content_type, self.vector_token).get("mutationId")
        if not isinstance(mutation, str) or not re.fullmatch(r"[a-zA-Z0-9-]{1,64}", mutation):
            raise ValueError("Vectorize response did not include a valid mutation ID")
        return mutation


def validate_vectors(vectors, count: int) -> None:
    if not isinstance(vectors, list) or len(vectors) != count:
        raise ValueError("embedding count does not match the batch")
    for vector in vectors:
        if not isinstance(vector, list) or len(vector) != DIMENSIONS or any(
            type(value) not in (int, float) or not -3.4028235e38 <= value <= 3.4028235e38
            for value in vector
        ):
            raise ValueError("invalid embedding values or dimensions")


def upload(
    client: Cloudflare, records: list[dict], fingerprints: dict, state_path: Path, batch_size: int, max_batches: int,
) -> dict:
    state_path = state_path.resolve()
    if any((parent / ".git").exists() for parent in state_path.parents):
        raise ValueError("state file must be outside Git repositories")
    state_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = state_path.with_name(state_path.name + ".lock")
    with os.fdopen(os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "rb") as lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("another upload is using this state file") from None
        return upload_locked(client, records, fingerprints, state_path, batch_size, max_batches)


def upload_locked(client, records, fingerprints, state_path, batch_size, max_batches):
    state = (json.loads(state_path.read_bytes()) if state_path.exists()
             else dict(version=1, target=client.target, accepted={}, mutations=[], pending=None))
    if state.get("version") != 1 or state.get("target") != client.target:
        raise ValueError("state file belongs to a different model or destination")
    write_private_file(state_path, json_bytes(state) + b"\n")
    accepted = state["accepted"]
    by_id = {record["id"]: record for record in records}
    updated = 0
    for _ in range(max_batches):
        pending = state["pending"]
        if pending is not None:
            ids = pending["ids"]
            if [fingerprints.get(identifier) for identifier in ids] != pending["fingerprints"]:
                raise ValueError("pending upload belongs to changed input, resume the prior export first")
            vectors = pending["vectors"]
        else:
            ids = [identifier for identifier in by_id if accepted.get(identifier) != fingerprints[identifier]][:batch_size]
            if not ids:
                break
            vectors = client.embed([by_id[identifier]["text"] for identifier in ids])
            validate_vectors(vectors, len(ids))
            state["pending"] = dict(ids=ids, fingerprints=[fingerprints[identifier] for identifier in ids], vectors=vectors)
            write_private_file(state_path, json_bytes(state) + b"\n")
        validate_vectors(vectors, len(ids))
        ndjson = b"".join(
            json_bytes(dict(id=identifier, values=vector, metadata=by_id[identifier]["metadata"])) + b"\n"
            for identifier, vector in zip(ids, vectors, strict=True)
        )
        mutation = client.upsert(ndjson)
        accepted.update({identifier: fingerprints[identifier] for identifier in ids})
        state["pending"] = None
        state["mutations"].append(mutation)
        write_private_file(state_path, json_bytes(state) + b"\n")
        updated += len(ids)
    return dict(
        submitted_this_run=updated,
        remaining=sum(accepted.get(identifier) != fingerprint for identifier, fingerprint in fingerprints.items()),
        obsolete_ids_in_state=len(accepted.keys() - fingerprints.keys()),
        latest_accepted_mutation=state["mutations"][-1] if state["mutations"] else None,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--apply", action="store_true", help="Make actual Workers AI and Vectorize requests.")
    parser.add_argument("--index")
    parser.add_argument("--state", type=Path)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--max-batches", type=int, default=1)
    args = parser.parse_args()
    if not 1 <= args.batch_size <= 32 or not 1 <= args.max_batches <= 5000:
        parser.error("--batch-size must be between 1 and 32 and --max-batches between 1 and 5000")
    try:
        records, fingerprints = load_export(args.manifest)
        if not args.apply:
            report = dict(verified_records=len(records), model=MODEL, dimensions=DIMENSIONS)
        else:
            if not args.index or not args.state:
                parser.error("--apply requires --index and --state")
            variables = ["CLOUDFLARE_ACCOUNT_ID", "RINZE_WORKERS_AI_TOKEN", "RINZE_VECTORIZE_TOKEN"]
            if not all(os.environ.get(name) for name in variables):
                parser.error("set " + ", ".join(variables))
            client = Cloudflare(os.environ[variables[0]], args.index, os.environ[variables[1]], os.environ[variables[2]])
            report = upload(client, records, fingerprints, args.state, args.batch_size, args.max_batches)
        print(json.dumps(report, indent=2, sort_keys=True))
    except (ValueError, OSError, KeyError, TypeError) as error:
        print(f"Could not process corpus: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
