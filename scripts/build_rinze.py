#!/usr/bin/env python3
"""Build Rinze Morino (杜野凛世) Roleplay RAG corpus from ShinyGroup/SCTranslationData.

Outputs in the directory specified by --output:
  - rinze_episodes.jsonl     : Episode-level corpus for episodic memory RAG
  - rinze_style_pairs.jsonl  : Turn-level (context -> Rinze reply) corpus for style few-shot RAG
  - rinze_profile.json       : Official profile metadata + corpus statistics
  - rinze_rag.db             : SQLite + FTS5 (trigram) searchable dual-index database
  - stats_report.json        : Data coverage & QA audit report
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sqlite3
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

# Official idol short-name -> full Chinese name mapping (from 翻译格式和规范.md + newer units)
IDOL_NAME_ZH = {
    "真乃": "樱木真乃",
    "灯織": "风野灯织",
    "めぐる": "八宫巡",
    "恋鐘": "月冈恋钟",
    "摩美々": "田中摩美美",
    "咲耶": "白濑咲耶",
    "結華": "三峰结华",
    "霧子": "幽谷雾子",
    "果穂": "小宫果穗",
    "智代子": "园田智代子",
    "樹里": "西城树里",
    "凛世": "杜野凛世",
    "夏葉": "有栖川夏叶",
    "甘奈": "大崎甘奈",
    "甜花": "大崎甜花",
    "千雪": "桑山千雪",
    "リンゼ": "杜野凛世",
    "冬優子": "黛冬优子",
    "愛依": "和泉爱依",
    "透": "浅仓透",
    "円香": "樋口圆香",
    "小糸": "福丸小糸",
    "雛菜": "市川雏菜",
    "にちか": "七草日花",
    "美琴": "绯田美琴",
    "ルカ": "斑鸠路加",
    "はるき": "郁田春希",
    "羽那": "铃木羽那",
    "はづき": "七草叶月",
    "プロデューサー": "制作人",
    "ストレイライト": "Straylight",
}

CATEGORY_WEIGHTS = {
    "wing": 1.30,
    "grad": 1.35,
    "landing_point": 1.35,
    "step": 1.40,
    "thanksgiving": 1.25,
    "rinze_card": 1.25,
    "unit_or_283_event": 1.20,
    "other_idol_card": 1.05,
    "birthday": 1.00,
    "holiday": 0.90,
    "morning": 0.80,
    "mypage": 0.85,
    "promise": 1.15,
    "other": 0.90,
}

# Speakers containing 凛世 that are NOT Rinze herself
EXCLUDED_RINZE_SPEAKERS = {
    "凛世の同級生",
    "凛世の姉",
    "凛世の母",
    "凛世の父",
    "凛世のおばさま",
}

RINZE_NOTE_SPEAKERS = {
    "凛世の手帳",
    "凛世のメッセージ",
}

FILLER_ONLY_RE = re.compile(
    r"^[\s…・。、，．.！!？?～~ー\-—─（）()「」『』“”\"'♪☆★っすよなあうんえっはい]+$"
)


def load_csv_map(path: Path) -> dict[str, str]:
    mapping: dict[str, str] = {}
    if not path.exists():
        return mapping
    with path.open("r", encoding="utf-8-sig", errors="replace", newline="") as f:
        reader = csv.reader(f)
        next(reader, None)  # skip header
        for row in reader:
            if len(row) >= 2:
                k = row[0].strip()
                v = row[1].strip()
                if k and v and not k.startswith("#"):
                    mapping[k] = v
    return mapping


def load_rinze_profile(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    with path.open("r", encoding="utf-8-sig", errors="replace", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            if row.get("id") == "12" or "Rinze" in (row.get("nameKana") or ""):
                return {
                    "id": 12,
                    "name_ja": "杜野凛世",
                    "name_zh": "杜野凛世",
                    "name_kana": row.get("nameKana", ""),
                    "unit": row.get("unit", "放课后Climax Girls"),
                    "star_sign": row.get("starSign", ""),
                    "birthplace": row.get("place", ""),
                    "hobby": row.get("hobby", ""),
                    "specialty": row.get("specialty", ""),
                    "cv": row.get("characterVoice", ""),
                }
    return {}


def normalize_text(raw: str, join_lines: bool = True) -> str:
    if not raw:
        return ""
    s = raw.replace("\\r\\n", "\n").replace("\\n", "\n").replace("\r\n", "\n")
    s = s.replace("\u3000", " ")
    if join_lines:
        lines = [ln.strip() for ln in s.split("\n") if ln.strip()]
        s = " ".join(lines)
    else:
        lines = [ln.strip() for ln in s.split("\n")]
        s = "\n".join(lines).strip()
    s = re.sub(r"[ \t]{2,}", " ", s).strip()
    return s


def map_speaker_zh(name_ja: str, name_map: dict[str, str]) -> str:
    if not name_ja:
        return "旁白"
    if name_ja in IDOL_NAME_ZH:
        return IDOL_NAME_ZH[name_ja]
    if name_ja in name_map:
        return name_map[name_ja]
    if "＆" in name_ja:
        parts = [map_speaker_zh(p.strip(), name_map) for p in name_ja.split("＆")]
        return "＆".join(parts)
    return name_ja


def classify_speaker(name_ja: str, row_id: str) -> str:
    if row_id == "select":
        return "select"
    if not name_ja:
        return "narration"
    if name_ja in ("凛世", "リンゼ"):
        return "rinze_solo"
    if name_ja in RINZE_NOTE_SPEAKERS:
        return "rinze_note"
    if name_ja in EXCLUDED_RINZE_SPEAKERS:
        return "other"
    if "凛世" in name_ja or "リンゼ" in name_ja:
        return "rinze_group"
    return "other"


def classify_episode(rel_parts: tuple[str, ...]) -> tuple[str, str, str]:
    """Return (category, series_or_card, chapter_title)."""
    top = rel_parts[0]
    chapter_title = Path(rel_parts[-1]).stem
    mid = "/".join(rel_parts[1:-1]) if len(rel_parts) > 2 else ""

    if top == "杜野凛世":
        sub = rel_parts[1] if len(rel_parts) > 1 else ""
        if sub == "W.I.N.G.編":
            return "wing", "W.I.N.G.編", chapter_title
        if sub == "G.R.A.D.編":
            return "grad", "G.R.A.D.編", chapter_title
        if sub == "Landing Point編":
            return "landing_point", "Landing Point編", chapter_title
        if sub == "S.T.E.P編":
            return "step", "S.T.E.P編", chapter_title
        if sub == "ファン感謝祭編":
            return "thanksgiving", "ファン感謝祭編", chapter_title
        if sub == "Morning":
            return "morning", "Morning", chapter_title
        if sub == "誕生日":
            return "birthday", "誕生日", chapter_title
        if sub == "节日剧情":
            return "holiday", mid or "节日剧情", chapter_title
        if sub == "约定":
            return "promise", "约定", chapter_title
        return "rinze_card", mid or sub, chapter_title

    if top == "283活动剧情":
        return "unit_or_283_event", mid or top, chapter_title
    if top == "主页剧情":
        return "mypage", mid or top, chapter_title
    if top == "营业剧情":
        return "other", mid or top, chapter_title
    return "other_idol_card", f"{top}/{mid}" if mid else top, chapter_title


def is_high_signal_reply(ja: str, zh: str) -> bool:
    """Filter out ultra-short filler turns for dynamic style few-shot retrieval."""
    text = zh or ja
    if not text:
        return False
    # Strip punctuation/spaces to measure real content length
    core = re.sub(r"[\s…・。、，．.！!？?～~ー\-—─（）()「」『』“”\"'♪☆★]", "", text)
    if len(core) < 6:
        return False
    return not FILLER_ONLY_RE.match(text)


def select_key_quotes(turns: list[dict[str, Any]], max_quotes: int = 3) -> list[dict[str, str]]:
    """Pick representative high-signal solo Rinze quotes from an episode."""
    candidates = [
        t
        for t in turns
        if t["role"] == "rinze_solo" and is_high_signal_reply(t["ja"], t["zh"])
    ]
    if not candidates:
        return []
    # Score by moderate length (15-80 chars is usually most expressive and self-contained)
    def score(t: dict[str, Any]) -> float:
        text = t["zh"] or t["ja"]
        n = len(text)
        length_score = 1.0 - abs(n - 38) / 80.0
        has_zh_bonus = 0.5 if t["zh"] else 0.0
        # Slight bonus for characteristic markers (?, !, っす)
        style_bonus = 0.2 if ("っす" in t["ja"] or "！" in text or "？" in text) else 0.0
        return length_score + has_zh_bonus + style_bonus

    ranked = sorted(candidates, key=score, reverse=True)
    picked: list[dict[str, str]] = []
    seen: set[str] = set()
    for t in ranked:
        key = t["zh"] or t["ja"]
        if key in seen:
            continue
        seen.add(key)
        picked.append({"ja": t["ja"], "zh": t["zh"]})
        if len(picked) >= max_quotes:
            break
    return picked


def parse_episode_csv(
    fp: Path,
    story_dir: Path,
    comm_story_map: dict[str, str],
    name_map: dict[str, str],
) -> dict[str, Any] | None:
    rel = fp.relative_to(story_dir)
    rel_parts = rel.parts

    with fp.open("r", encoding="utf-8-sig", errors="replace", newline="") as f:
        rows = list(csv.reader(f))
    if len(rows) < 2:
        return None

    header = [c.strip() for c in rows[0]]
    if len(header) < 4 or header[0] != "id":
        return None

    game_event_path = ""
    translator = ""
    raw_lines: list[dict[str, Any]] = []
    rinze_line_count = 0
    rinze_solo_line_count = 0
    comm_filled_count = 0

    for idx, r in enumerate(rows[1:], start=2):
        if not r:
            continue
        row_id = r[0].strip() if len(r) > 0 else ""
        name_ja = r[1].strip() if len(r) > 1 else ""
        text_raw = r[2].strip() if len(r) > 2 else ""
        trans_raw = r[3].strip() if len(r) > 3 else ""

        if row_id == "info":
            game_event_path = name_ja
            continue
        if row_id == "译者":
            translator = name_ja
            continue
        if not text_raw and not trans_raw:
            continue

        # Fill missing trans from comm-story.csv if available
        if not trans_raw and text_raw in comm_story_map:
            trans_raw = comm_story_map[text_raw]
            comm_filled_count += 1

        role = classify_speaker(name_ja, row_id)
        if role in ("rinze_solo", "rinze_note", "rinze_group"):
            rinze_line_count += 1
        if role == "rinze_solo":
            rinze_solo_line_count += 1

        raw_lines.append(
            {
                "line_no": idx,
                "line_id": row_id,
                "speaker_ja": name_ja,
                "speaker_zh": "选项" if role == "select" else map_speaker_zh(name_ja, name_map),
                "role": role,
                "ja": normalize_text(text_raw, join_lines=True),
                "zh": normalize_text(trans_raw, join_lines=True),
            }
        )

    # Keep episode if Rinze speaks OR if it belongs directly under 杜野凛世/
    is_rinze_folder = rel_parts[0] == "杜野凛世"
    if rinze_line_count == 0 and not is_rinze_folder:
        return None

    # Merge consecutive lines by the same speaker & role into turns
    turns: list[dict[str, Any]] = []
    for ln in raw_lines:
        if (
            turns
            and turns[-1]["speaker_ja"] == ln["speaker_ja"]
            and turns[-1]["role"] == ln["role"]
            and ln["role"] != "select"
        ):
            prev = turns[-1]
            prev["line_ids"].append(ln["line_id"])
            if ln["ja"]:
                prev["ja"] = f"{prev['ja']}\n{ln['ja']}" if prev["ja"] else ln["ja"]
            if ln["zh"]:
                prev["zh"] = f"{prev['zh']}\n{ln['zh']}" if prev["zh"] else ln["zh"]
        else:
            turns.append(
                {
                    "turn_index": len(turns),
                    "line_ids": [ln["line_id"]],
                    "speaker_ja": ln["speaker_ja"],
                    "speaker_zh": ln["speaker_zh"],
                    "role": ln["role"],
                    "ja": ln["ja"],
                    "zh": ln["zh"],
                }
            )

    category, series_or_card, chapter_title = classify_episode(rel_parts)
    episode_id = (
        game_event_path.replace(".json", "").replace("/", "__")
        if game_event_path
        else rel.as_posix().replace(".csv", "").replace("/", "__")
    )

    participants: list[str] = []
    seen_p: set[str] = set()
    for t in turns:
        if t["role"] in ("narration", "select"):
            continue
        sp = t["speaker_zh"]
        if sp and sp not in seen_p:
            seen_p.add(sp)
            participants.append(sp)

    total_lines = len(raw_lines)
    translated_lines = sum(1 for ln in raw_lines if ln["zh"])
    rinze_turns = [t for t in turns if t["role"] == "rinze_solo"]

    dialogue_lines_zh = []
    dialogue_lines_ja = []
    for t in turns:
        sp_zh = t["speaker_zh"]
        sp_ja = t["speaker_ja"] or "ナレーション"
        zh_body = (t["zh"] or t["ja"]).replace("\n", " ")
        ja_body = t["ja"].replace("\n", " ")
        dialogue_lines_zh.append(f"{sp_zh}：{zh_body}")
        dialogue_lines_ja.append(f"{sp_ja}：{ja_body}")

    return {
        "episode_id": episode_id,
        "game_event_path": game_event_path,
        "source_relpath": rel.as_posix(),
        "category": category,
        "category_weight": CATEGORY_WEIGHTS.get(category, 0.9),
        "series_or_card": series_or_card,
        "chapter_title": chapter_title,
        "translator": translator,
        "participants": participants,
        "total_lines": total_lines,
        "translated_lines": translated_lines,
        "translation_coverage": round(translated_lines / total_lines, 4) if total_lines else 0.0,
        "comm_filled_lines": comm_filled_count,
        "rinze_line_count": rinze_line_count,
        "rinze_solo_line_count": rinze_solo_line_count,
        "rinze_turn_count": len(rinze_turns),
        "key_quotes": select_key_quotes(turns, max_quotes=3),
        "dialogue_text_zh": "\n".join(dialogue_lines_zh),
        "dialogue_text_ja": "\n".join(dialogue_lines_ja),
        "turns": turns,
        # Placeholder fields for optional offline LLM summarization enrichment
        "summary_zh": "",
        "keywords": [],
        "source_quality": "manual" if translated_lines > 0 else "raw_ja",
    }


def extract_style_pairs(episode: dict[str, Any], window: int = 3) -> list[dict[str, Any]]:
    turns = episode["turns"]
    pairs: list[dict[str, Any]] = []

    for i, t in enumerate(turns):
        if t["role"] != "rinze_solo":
            continue

        # Collect up to `window` preceding turns as context
        ctx_turns = turns[max(0, i - window) : i]
        context = [
            {
                "speaker_ja": c["speaker_ja"],
                "speaker_zh": c["speaker_zh"],
                "role": c["role"],
                "ja": c["ja"],
                "zh": c["zh"],
            }
            for c in ctx_turns
        ]

        # Infer primary interlocutor from nearest preceding non-Rinze, non-narration turn
        interlocutor = "未知"
        for c in reversed(ctx_turns):
            if c["role"] == "other":
                interlocutor = c["speaker_zh"]
                break
            if c["role"] == "select":
                interlocutor = "制作人"
                break
        if interlocutor == "未知":
            # Fallback to episode participants excluding Rinze
            others = [p for p in episode["participants"] if p != "杜野凛世"]
            if others:
                interlocutor = others[0]

        has_zh = bool(t["zh"])
        high_signal = is_high_signal_reply(t["ja"], t["zh"])

        pairs.append(
            {
                "turn_id": f"{episode['episode_id']}__t{t['turn_index']:04d}",
                "episode_id": episode["episode_id"],
                "category": episode["category"],
                "category_weight": episode["category_weight"],
                "series_or_card": episode["series_or_card"],
                "chapter_title": episode["chapter_title"],
                "interlocutor": interlocutor,
                "context": context,
                "context_text_zh": "\n".join(
                    f"{c['speaker_zh']}：{(c['zh'] or c['ja']).replace(chr(10), ' ')}"
                    for c in context
                ),
                "response_ja": t["ja"],
                "response_zh": t["zh"],
                "has_zh": has_zh,
                "is_high_signal": high_signal,
                "source_quality": "manual" if has_zh else "raw_ja",
            }
        )

    return pairs


def build_sqlite_db(
    db_path: Path,
    episodes: list[dict[str, Any]],
    style_pairs: list[dict[str, Any]],
) -> str:

    conn = sqlite3.connect(str(db_path))
    cur = conn.cursor()

    # Check whether FTS5 trigram tokenizer is available (ideal for CJK substring BM25)
    tokenizer = "trigram"
    try:
        cur.execute("CREATE VIRTUAL TABLE _test_fts USING fts5(x, tokenize='trigram')")
        cur.execute("DROP TABLE _test_fts")
    except sqlite3.OperationalError:
        tokenizer = "unicode61"

    cur.executescript(
        f"""
        CREATE TABLE episodes (
            rowid INTEGER PRIMARY KEY AUTOINCREMENT,
            episode_id TEXT UNIQUE NOT NULL,
            category TEXT NOT NULL,
            category_weight REAL NOT NULL,
            series_or_card TEXT NOT NULL,
            chapter_title TEXT NOT NULL,
            source_relpath TEXT NOT NULL,
            participants_json TEXT NOT NULL,
            key_quotes_json TEXT NOT NULL,
            summary_zh TEXT NOT NULL,
            keywords_json TEXT NOT NULL,
            dialogue_text_zh TEXT NOT NULL,
            dialogue_text_ja TEXT NOT NULL,
            rinze_turn_count INTEGER NOT NULL,
            translation_coverage REAL NOT NULL,
            source_quality TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE episodes_fts USING fts5(
            episode_id UNINDEXED,
            series_or_card,
            chapter_title,
            participants,
            summary_zh,
            key_quotes,
            dialogue_text_zh,
            dialogue_text_ja,
            content='',
            tokenize='{tokenizer}'
        );

        CREATE TABLE style_pairs (
            rowid INTEGER PRIMARY KEY AUTOINCREMENT,
            turn_id TEXT UNIQUE NOT NULL,
            episode_id TEXT NOT NULL,
            category TEXT NOT NULL,
            category_weight REAL NOT NULL,
            series_or_card TEXT NOT NULL,
            chapter_title TEXT NOT NULL,
            interlocutor TEXT NOT NULL,
            context_json TEXT NOT NULL,
            context_text_zh TEXT NOT NULL,
            response_ja TEXT NOT NULL,
            response_zh TEXT NOT NULL,
            has_zh INTEGER NOT NULL,
            is_high_signal INTEGER NOT NULL,
            source_quality TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE style_pairs_fts USING fts5(
            turn_id UNINDEXED,
            interlocutor,
            series_or_card,
            context_text_zh,
            response_zh,
            response_ja,
            content='',
            tokenize='{tokenizer}'
        );

        CREATE INDEX idx_style_interlocutor ON style_pairs(interlocutor, is_high_signal, has_zh);
        CREATE INDEX idx_episodes_category ON episodes(category);
        """
    )

    for ep in episodes:
        participants_str = " ".join(ep["participants"])
        quotes_str = "\n".join(
            f"{q['zh']} {q['ja']}".strip() for q in ep["key_quotes"]
        )
        cur.execute(
            """
            INSERT INTO episodes (
                episode_id, category, category_weight, series_or_card, chapter_title,
                source_relpath, participants_json, key_quotes_json, summary_zh,
                keywords_json, dialogue_text_zh, dialogue_text_ja,
                rinze_turn_count, translation_coverage, source_quality
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                ep["episode_id"],
                ep["category"],
                ep["category_weight"],
                ep["series_or_card"],
                ep["chapter_title"],
                ep["source_relpath"],
                json.dumps(ep["participants"], ensure_ascii=False),
                json.dumps(ep["key_quotes"], ensure_ascii=False),
                ep["summary_zh"],
                json.dumps(ep["keywords"], ensure_ascii=False),
                ep["dialogue_text_zh"],
                ep["dialogue_text_ja"],
                ep["rinze_turn_count"],
                ep["translation_coverage"],
                ep["source_quality"],
            ),
        )
        rowid = cur.lastrowid
        cur.execute(
            """
            INSERT INTO episodes_fts (
                rowid, episode_id, series_or_card, chapter_title, participants,
                summary_zh, key_quotes, dialogue_text_zh, dialogue_text_ja
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rowid,
                ep["episode_id"],
                ep["series_or_card"],
                ep["chapter_title"],
                participants_str,
                ep["summary_zh"],
                quotes_str,
                ep["dialogue_text_zh"],
                ep["dialogue_text_ja"],
            ),
        )

    for sp in style_pairs:
        cur.execute(
            """
            INSERT INTO style_pairs (
                turn_id, episode_id, category, category_weight, series_or_card,
                chapter_title, interlocutor, context_json, context_text_zh,
                response_ja, response_zh, has_zh, is_high_signal, source_quality
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                sp["turn_id"],
                sp["episode_id"],
                sp["category"],
                sp["category_weight"],
                sp["series_or_card"],
                sp["chapter_title"],
                sp["interlocutor"],
                json.dumps(sp["context"], ensure_ascii=False),
                sp["context_text_zh"],
                sp["response_ja"],
                sp["response_zh"],
                1 if sp["has_zh"] else 0,
                1 if sp["is_high_signal"] else 0,
                sp["source_quality"],
            ),
        )
        rowid = cur.lastrowid
        cur.execute(
            """
            INSERT INTO style_pairs_fts (
                rowid, turn_id, interlocutor, series_or_card,
                context_text_zh, response_zh, response_ja
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rowid,
                sp["turn_id"],
                sp["interlocutor"],
                sp["series_or_card"],
                sp["context_text_zh"],
                sp["response_zh"],
                sp["response_ja"],
            ),
        )

    conn.commit()
    conn.close()
    return tokenizer


def main() -> int:
    parser = argparse.ArgumentParser(description="Build the Rinze corpus from ShinyGroup/SCTranslationData.")
    parser.add_argument("--source", required=True, type=Path, help="Root of the SCTranslationData checkout.")
    parser.add_argument("--output", required=True, type=Path, help="Private output directory outside Git repositories.")
    args = parser.parse_args()
    data_dir = args.source.resolve() / "data"
    story_dir = data_dir / "story"
    destination = args.output.resolve()
    if any((parent / ".git").exists() for parent in (destination, *destination.parents)):
        parser.error("output directory must be outside Git repositories")
    if not story_dir.is_dir():
        parser.error(f"missing story directory: {story_dir}")
    for filename in ("comm-story.csv", "name.csv", "profile.csv"):
        if not (data_dir / filename).is_file():
            parser.error(f"missing source file: {data_dir / filename}")

    comm_story_map = load_csv_map(data_dir / "comm-story.csv")
    name_map = load_csv_map(data_dir / "name.csv")
    profile = load_rinze_profile(data_dir / "profile.csv")
    all_csvs = sorted(story_dir.rglob("*.csv"), key=str)

    episodes: list[dict[str, Any]] = []
    seen_episode_ids: Counter[str] = Counter()
    all_style_pairs: list[dict[str, Any]] = []

    for fp in all_csvs:
        ep = parse_episode_csv(fp, story_dir, comm_story_map, name_map)
        if ep is None:
            continue
        # Ensure unique episode_id even if two CSVs share a game_event_path
        base_id = ep["episode_id"]
        seen_episode_ids[base_id] += 1
        if seen_episode_ids[base_id] > 1:
            ep["episode_id"] = f"{base_id}__dup{seen_episode_ids[base_id]}"
        episodes.append(ep)
        all_style_pairs.extend(extract_style_pairs(ep, window=3))

    if not episodes:
        parser.error(f"no Rinze episodes found in {story_dir}")

    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination) as temporary:
        output_dir = Path(temporary)
        stats = write_corpus(output_dir, episodes, all_style_pairs, profile, len(all_csvs))
        for artifact in output_dir.iterdir():
            artifact.chmod(0o600)
            artifact.replace(destination / artifact.name)
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    return 0


def write_corpus(
    output_dir: Path,
    episodes: list[dict[str, Any]],
    all_style_pairs: list[dict[str, Any]],
    profile: dict[str, Any],
    csv_count: int,
) -> dict[str, Any]:
    # Write JSONL files
    episodes_path = output_dir / "rinze_episodes.jsonl"
    with episodes_path.open("w", encoding="utf-8") as f:
        for ep in episodes:
            f.write(json.dumps(ep, ensure_ascii=False) + "\n")

    style_path = output_dir / "rinze_style_pairs.jsonl"
    with style_path.open("w", encoding="utf-8") as f:
        for sp in all_style_pairs:
            f.write(json.dumps(sp, ensure_ascii=False) + "\n")

    # Build SQLite FTS5 dual-index DB
    db_path = output_dir / "rinze_rag.db"
    tokenizer = build_sqlite_db(db_path, episodes, all_style_pairs)

    # Stats & QA report
    by_category = Counter(ep["category"] for ep in episodes)
    by_interlocutor = Counter(sp["interlocutor"] for sp in all_style_pairs)
    high_signal_pairs = [sp for sp in all_style_pairs if sp["is_high_signal"]]
    high_signal_zh_pairs = [sp for sp in high_signal_pairs if sp["has_zh"]]
    total_rinze_lines = sum(ep["rinze_line_count"] for ep in episodes)
    total_rinze_solo_lines = sum(ep["rinze_solo_line_count"] for ep in episodes)
    total_comm_filled = sum(ep["comm_filled_lines"] for ep in episodes)
    avg_trans_cov = (
        round(sum(ep["translation_coverage"] for ep in episodes) / len(episodes), 4)
        if episodes
        else 0.0
    )

    stats = {
        "total_repo_csvs_scanned": csv_count,
        "rinze_episodes_count": len(episodes),
        "total_rinze_lines": total_rinze_lines,
        "total_rinze_solo_lines": total_rinze_solo_lines,
        "total_style_pairs": len(all_style_pairs),
        "high_signal_style_pairs": len(high_signal_pairs),
        "high_signal_zh_style_pairs": len(high_signal_zh_pairs),
        "comm_story_autofilled_lines": total_comm_filled,
        "average_episode_translation_coverage": avg_trans_cov,
        "sqlite_fts5_tokenizer": tokenizer,
        "episodes_by_category": dict(by_category.most_common()),
        "style_pairs_by_interlocutor_top15": dict(by_interlocutor.most_common(15)),
    }

    profile_out = {
        "profile": profile,
        "stats_summary": {
            "episodes": len(episodes),
            "style_pairs": len(all_style_pairs),
            "high_signal_zh_style_pairs": len(high_signal_zh_pairs),
        },
    }
    (output_dir / "rinze_profile.json").write_text(
        json.dumps(profile_out, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (output_dir / "stats_report.json").write_text(
        json.dumps(stats, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    return stats


if __name__ == "__main__":
    raise SystemExit(main())
