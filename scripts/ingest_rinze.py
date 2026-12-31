#!/usr/bin/env python3
"""Prepare local Story MCP index data from a read-only Rinze SQLite snapshot."""

import argparse
import hashlib
import json
import sqlite3
import sys
from collections import Counter
from collections.abc import Iterator
from contextlib import closing
from pathlib import Path
from tempfile import NamedTemporaryFile

MODEL = "@cf/baai/bge-m3"
DIMENSIONS = 1024
CHUNK_VERSION = 1
CHUNK_CHARS = 550
OVERLAP_CHARS = 90
MAX_METADATA_BYTES = 10 * 1024


def json_bytes(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def dialogue_windows(lines: list[str], cap: int, overlap: int) -> Iterator[tuple[int, int]]:
    start = 0
    while start < len(lines):
        end = start + 1
        length = len(lines[start])
        while end < len(lines) and length + 1 + len(lines[end]) <= cap:
            length += 1 + len(lines[end])
            end += 1
        yield start, end
        if end == len(lines):
            break
        next_start = end
        length = 0
        while next_start > start + 1:
            length += len(lines[next_start - 1]) + (1 if next_start < end else 0)
            if length > overlap:
                break
            next_start -= 1
        start = next_start


def vector_record(prefix: str, source_id: str, text: str, metadata: dict) -> dict:
    identifier = f"{prefix}:{sha256(source_id.encode())[:32]}"
    if len(identifier.encode()) > 64:
        raise ValueError("vector ID exceeds the byte limit")
    if len(json_bytes(metadata)) > MAX_METADATA_BYTES:
        raise ValueError(f"metadata exceeds the byte limit for {identifier}")
    return dict(id=identifier, text=text, metadata=metadata)


def read_episode_turns(path: Path) -> dict:
    records = {}
    with path.open(encoding="utf8") as source:
        for number, line in enumerate(source, 1):
            if not line.strip():
                continue
            try:
                episode = json.loads(line)
            except ValueError as error:
                raise ValueError(f"invalid episode JSON at line {number}") from error
            key = episode["episode_id"]
            if key in records:
                raise ValueError(f"duplicate episode ID at line {number}")
            records[key] = episode
    return records


def prepare_episodes(db, episode_turns: dict, skipped: Counter) -> Iterator[dict]:
    for row in db.execute("""
        SELECT episode_id, category, series_or_card, chapter_title, summary_zh,
               participants_json, dialogue_text_zh
        FROM episodes ORDER BY episode_id
    """):
        episode = episode_turns.pop(row["episode_id"], None)
        if episode is None or episode["dialogue_text_zh"] != row["dialogue_text_zh"]:
            raise ValueError("SQLite and episode JSONL snapshots do not match")
        lines = []
        turns = []
        for turn in episode["turns"]:
            body = turn["zh"] or turn["ja"]
            line = f'{turn["speaker_zh"]}：{body.replace(chr(10), " ")}'.strip()
            if not line:
                continue
            lines.append(line)
            turns.append(turn)
        if not lines:
            skipped["empty_episode"] += 1
            continue
        if [line.strip() for line in row["dialogue_text_zh"].splitlines() if line.strip()] != lines:
            raise ValueError("episode turn metadata does not match its dialogue")
        participants = json.loads(row["participants_json"])
        for chunk_index, (start, end) in enumerate(dialogue_windows(lines, CHUNK_CHARS, OVERLAP_CHARS)):
            body = "\n".join(lines[start:end])
            chunk_turns = turns[start:end]
            choices = [str(i) for i, turn in enumerate(chunk_turns) if turn["role"] == "select"]
            fallback_lines = [str(i) for i, turn in enumerate(chunk_turns) if not turn["zh"] and turn["ja"]]
            metadata = dict(
                kind="episode", episode_id=row["episode_id"], category=row["category"],
                series_or_card=row["series_or_card"], chapter_title=row["chapter_title"],
                chunk_idx=chunk_index, text=body, participants=participants,
                starts_at_turn=start, ends_before_turn=end,
                has_choice=bool(choices), choice_lines=choices,
                rinze_speaks=any(turn["role"] == "rinze_solo" for turn in chunk_turns),
                contains_japanese_fallback=bool(fallback_lines), japanese_fallback_lines=fallback_lines,
                oversized_turn=any(len(line) > CHUNK_CHARS for line in lines[start:end]),
            )
            parts = [row["series_or_card"], row["chapter_title"], "、".join(participants)]
            if row["summary_zh"].strip():
                parts.append(row["summary_zh"])
            parts.append(body)
            yield vector_record("ep", f'{row["episode_id"]}:{chunk_index}', "\n".join(filter(None, parts)), metadata)
    if episode_turns:
        raise ValueError("episode JSONL contains IDs missing from SQLite")


def prepare_style(db, skipped: Counter) -> Iterator[dict]:
    seen = set()
    for row in db.execute("""
        SELECT turn_id, episode_id, category, series_or_card, chapter_title,
               interlocutor, context_json, context_text_zh, response_zh
        FROM style_pairs WHERE is_high_signal = 1 AND has_zh = 1 ORDER BY turn_id
    """):
        context = row["context_text_zh"].strip()
        response = row["response_zh"].strip()
        if not context or not response:
            skipped["empty_style"] += 1
            continue
        if any(not turn["zh"] and turn["ja"] for turn in json.loads(row["context_json"])):
            skipped["untranslated_style_context"] += 1
            continue
        pair = (context, response)
        if pair in seen:
            skipped["duplicate_style"] += 1
            continue
        seen.add(pair)
        yield vector_record("st", row["turn_id"], f"{context}\n凛世：{response}", dict(
            kind="style", category=row["category"], episode_id=row["episode_id"], turn_id=row["turn_id"],
            series_or_card=row["series_or_card"], chapter_title=row["chapter_title"],
            interlocutor=row["interlocutor"], context=context, response=response,
        ))


def build_corpus(database: Path, episodes: Path) -> tuple[list[dict], dict]:
    skipped = Counter()
    with closing(sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        records = [*prepare_episodes(db, read_episode_turns(episodes), skipped), *prepare_style(db, skipped)]
    fingerprints = {record["id"]: sha256(json_bytes(record)) for record in records}
    if len(fingerprints) != len(records):
        raise ValueError("duplicate vector IDs")
    counts = Counter(record["metadata"]["kind"] for record in records)
    manifest = dict(
        schema_version=1, model=MODEL, dimensions=DIMENSIONS, metric="cosine",
        chunk_version=CHUNK_VERSION, chunk_chars=CHUNK_CHARS, overlap_chars=OVERLAP_CHARS,
        counts=dict(counts), skipped=dict(skipped), oversized_turn_chunks=sum(
            record["metadata"].get("oversized_turn", False) for record in records
        ), max_metadata_bytes=max((len(json_bytes(record["metadata"])) for record in records), default=0),
        input_sha256=sha256(b"".join(json_bytes(record) + b"\n" for record in records)),
        records=fingerprints,
    )
    return records, manifest


def write_private_file(destination: Path, content: bytes) -> None:
    with NamedTemporaryFile(dir=destination.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(content)
            output.close()
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--episodes", type=Path, help="Default: rinze_episodes.jsonl alongside the database.")
    parser.add_argument("--output", type=Path, help="Optional private output directory outside the source and project repositories.")
    args = parser.parse_args()
    episodes = args.episodes or args.database.with_name("rinze_episodes.jsonl")
    try:
        records, manifest = build_corpus(args.database, episodes)
        if args.output:
            destination = args.output.resolve()
            if any((parent / ".git").exists() for parent in (destination, *destination.parents)):
                raise ValueError("output directory must be outside Git repositories")
            destination.mkdir(mode=0o700, parents=True, exist_ok=True)
            filename = f'corpus-{manifest["input_sha256"]}.ndjson'
            write_private_file(destination / filename, b"".join(json_bytes(record) + b"\n" for record in records))
            write_private_file(destination / "manifest.json", json_bytes(dict(manifest, data_file=filename)) + b"\n")
        summary = {key: value for key, value in manifest.items() if key != "records"}
        print(json.dumps(summary, ensure_ascii=False, indent=2, sort_keys=True))
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError) as error:
        print(f"Could not prepare corpus: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
