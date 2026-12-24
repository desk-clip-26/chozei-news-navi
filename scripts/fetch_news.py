#!/usr/bin/env python3
"""
徴税 NEWS まとめ — 公開ニュース自動収集・分類・AI参考コメント付与スクリプト

特徴:
- Python 3 標準ライブラリのみで動作（追加パッケージ不要）
- RSS 2.0 / Atom / RSS 1.0 (RDF) に対応
- 著作権配慮: 見出し・配信元・公開日時・URL・RSS概要（プレーンテキスト最大160字）のみ保持し、
  外部記事本文のスクレイピングは一切行わない
- 安全設計:
  - HTMLタグ完全除去およびURLスキーム検証（http/httpsのみ許可）
  - 一部フィード失敗でも全体停止させず継続
  - 全件失敗または0件異常時は既存 data/news.json を上書き保護
  - GEMINI_API_KEY 未設定・エラー・レート制限時は警告ログを出して通常更新を継続
"""

from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import hashlib
import html
import json
import logging
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

JST = dt.timezone(dt.timedelta(hours=9), name="JST")

TRACKING_QUERY_KEYS = {
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "utm_id",
    "fbclid",
    "gclid",
    "yclid",
    "mc_cid",
    "mc_eid",
    "ref",
    "ref_src",
    "oc",
}

FORBIDDEN_AI_PHRASES = (
    "アプリ提案",
    "アプリ開発",
    "システム開発",
    "システム改善案",
    "開発アイデア",
    "ツール開発",
    "別アプリ",
    "新規アプリ",
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("chozei_news_navi")


def load_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def save_json_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(".json.tmp")
    with tmp_path.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    tmp_path.replace(path)


def strip_html_completely(raw: str | None) -> str:
    """HTMLタグ・スクリプト・エンティティを徹底的に除去し、安全なプレーンテキストを返す。"""
    if not raw:
        return ""
    text = str(raw)
    # Remove script/style blocks first
    text = re.sub(r"(?is)<(script|style)\b[^>]*>.*?</\1>", " ", text)
    # Iteratively unescape & strip tags to defeat double-encoded HTML tags
    for _ in range(3):
        text = html.unescape(text)
        text = re.sub(r"(?s)<[^>]*>", " ", text)
    # Remove stray angle brackets just in case
    text = text.replace("<", " ").replace(">", " ")
    # Normalize unicode whitespace and control characters
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def truncate_text(text: str, max_length: int) -> str:
    if len(text) <= max_length:
        return text
    clipped = text[: max(1, max_length - 1)].rstrip(" 、。,.・-–—")
    return clipped + "…"


def validate_http_url(raw_url: str | None) -> str | None:
    """http または https スキームの安全なURLのみ許可する。"""
    if not raw_url:
        return None
    cleaned = raw_url.strip()
    if any(ch in cleaned for ch in ("\r", "\n", "\t", " ")):
        cleaned = cleaned.split()[0]
    try:
        parsed = urllib.parse.urlsplit(cleaned)
    except ValueError:
        return None
    if parsed.scheme.lower() not in ("http", "https"):
        return None
    if not parsed.netloc:
        return None
    return cleaned


def normalize_url_for_dedup(raw_url: str) -> str:
    parsed = urllib.parse.urlsplit(raw_url.strip())
    scheme = parsed.scheme.lower()
    netloc = parsed.netloc.lower()
    if netloc.startswith("www."):
        netloc = netloc[4:]
    path = re.sub(r"/+$", "", parsed.path) or "/"
    query_pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=False)
    filtered_pairs = [
        (k, v)
        for k, v in query_pairs
        if k.lower() not in TRACKING_QUERY_KEYS and not k.lower().startswith("utm_")
    ]
    filtered_pairs.sort()
    query = urllib.parse.urlencode(filtered_pairs)
    return urllib.parse.urlunsplit((scheme, netloc, path, query, ""))


def normalize_title_for_dedup(title: str) -> str:
    norm = unicodedata.normalize("NFKC", title).lower()
    norm = re.sub(r"[「」『』【】\[\]()（）〈〉《》・、。.,!！?？:：;；/／\-‐‑–—―\s]", "", norm)
    return norm


def make_article_id(norm_url: str, norm_title: str) -> str:
    key = norm_url if norm_url else norm_title
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]


def parse_datetime(raw: str | None) -> dt.datetime | None:
    if not raw:
        return None
    text = raw.strip()
    if not text:
        return None

    # RFC 2822 (RSS 2.0 pubDate)
    try:
        parsed = email.utils.parsedate_to_datetime(text)
        if parsed is not None:
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=JST)
            return parsed.astimezone(JST)
    except (TypeError, ValueError, IndexError):
        pass

    # ISO 8601 (Atom / RDF dc:date)
    iso_candidate = text
    if iso_candidate.endswith("Z"):
        iso_candidate = iso_candidate[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(iso_candidate)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=JST)
        return parsed.astimezone(JST)
    except ValueError:
        pass

    # Fallback common Japanese/slash date patterns
    patterns = (
        "%Y/%m/%d %H:%M:%S",
        "%Y/%m/%d %H:%M",
        "%Y/%m/%d",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d",
        "%Y年%m月%d日",
    )
    for fmt in patterns:
        try:
            parsed = dt.datetime.strptime(text, fmt)
            return parsed.replace(tzinfo=JST)
        except ValueError:
            continue
    return None


def local_name(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1].lower()
    return tag.lower()


def find_child_text(elem: ET.Element, candidate_names: tuple[str, ...]) -> str:
    for child in elem:
        if local_name(child.tag) in candidate_names:
            text = "".join(child.itertext()).strip()
            if text:
                return text
    return ""


def extract_atom_link(entry: ET.Element) -> str:
    fallback = ""
    for child in entry:
        if local_name(child.tag) == "link":
            href = (child.attrib.get("href") or "").strip()
            rel = (child.attrib.get("rel") or "alternate").strip().lower()
            if href and rel == "alternate":
                return href
            if href and not fallback:
                fallback = href
            if not href and child.text and child.text.strip():
                fallback = child.text.strip()
    return fallback


def split_google_news_title(raw_title: str, explicit_source: str) -> tuple[str, str]:
    """Googleニュースの見出し末尾に付く ' - 配信元名' を分離して整える。"""
    title = strip_html_completely(raw_title)
    source = strip_html_completely(explicit_source)

    if source and title.endswith(f" - {source}"):
        title = title[: -(len(source) + 3)].strip()
    elif " - " in title:
        head, tail = title.rsplit(" - ", 1)
        if head.strip() and 1 <= len(tail.strip()) <= 40:
            if not source:
                source = tail.strip()
            title = head.strip()

    return title, source


def clean_google_news_summary(raw_summary: str, title: str, source: str, max_len: int) -> str:
    """GoogleニュースRSSのdescriptionはタイトルと配信元の繰り返しになりやすいため整形する。"""
    text = strip_html_completely(raw_summary)
    if not text:
        return ""
    if source and text.endswith(source):
        candidate = text[: -len(source)].strip(" -–—・|")
        if candidate:
            text = candidate
    # 概要が見出しとほぼ同一であれば冗長表示を避けるため空にする
    if normalize_title_for_dedup(text) == normalize_title_for_dedup(title):
        return ""
    return truncate_text(text, max_len)


def fetch_url_bytes(url: str, timeout: int, user_agent: str) -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": user_agent,
            "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
            "Accept-Language": "ja,en;q=0.5",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def parse_feed_xml(
    xml_bytes: bytes,
    default_source: str,
    is_google_news: bool,
    max_summary_len: int,
) -> list[dict[str, Any]]:
    """RSS 2.0 / Atom / RSS 1.0 (RDF) を統一フォーマットへパースする。"""
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        # 一部自治体/官公庁フィードで文字コード宣言や制御文字が混ざる場合へのフォールバック
        decoded = xml_bytes.decode("utf-8", errors="replace")
        decoded = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", decoded)
        root = ET.fromstring(decoded.encode("utf-8"))

    root_name = local_name(root.tag)
    entries: list[dict[str, Any]] = []

    if root_name == "feed":
        # Atom
        feed_title = find_child_text(root, ("title",))
        for entry in root:
            if local_name(entry.tag) != "entry":
                continue
            raw_title = find_child_text(entry, ("title",))
            raw_link = extract_atom_link(entry)
            raw_date = find_child_text(entry, ("published", "updated", "date"))
            raw_summary = find_child_text(entry, ("summary", "content", "description"))
            raw_source = ""
            for child in entry:
                if local_name(child.tag) == "source":
                    raw_source = find_child_text(child, ("title",)) or "".join(child.itertext()).strip()
                    break
            entries.append(
                {
                    "raw_title": raw_title,
                    "raw_link": raw_link,
                    "raw_date": raw_date,
                    "raw_summary": raw_summary,
                    "raw_source": raw_source or default_source or feed_title,
                }
            )
    else:
        # RSS 2.0 (<rss><channel><item>) or RSS 1.0 (<rdf:RDF><item>)
        channel_title = ""
        item_elements: list[ET.Element] = []
        for elem in root.iter():
            lname = local_name(elem.tag)
            if lname == "channel" and not channel_title:
                channel_title = find_child_text(elem, ("title",))
            elif lname == "item":
                item_elements.append(elem)

        for item in item_elements:
            raw_title = find_child_text(item, ("title",))
            raw_link = find_child_text(item, ("link",))
            raw_date = find_child_text(item, ("pubdate", "date", "published", "updated"))
            raw_summary = find_child_text(item, ("description", "summary"))
            raw_source = find_child_text(item, ("source", "creator"))
            entries.append(
                {
                    "raw_title": raw_title,
                    "raw_link": raw_link,
                    "raw_date": raw_date,
                    "raw_summary": raw_summary,
                    "raw_source": raw_source or default_source or channel_title,
                }
            )

    normalized_items: list[dict[str, Any]] = []
    for entry in entries:
        safe_url = validate_http_url(entry["raw_link"])
        if not safe_url:
            continue

        if is_google_news:
            title, source = split_google_news_title(entry["raw_title"], entry["raw_source"])
            summary = clean_google_news_summary(entry["raw_summary"], title, source, max_summary_len)
        else:
            title = strip_html_completely(entry["raw_title"])
            source = strip_html_completely(entry["raw_source"]) or default_source or "公開情報"
            summary = truncate_text(strip_html_completely(entry["raw_summary"]), max_summary_len)
            if normalize_title_for_dedup(summary) == normalize_title_for_dedup(title):
                summary = ""

        if not title or len(title) < 4:
            continue

        published_dt = parse_datetime(entry["raw_date"])
        normalized_items.append(
            {
                "title": title,
                "source": source or "公開情報",
                "url": safe_url,
                "published_dt": published_dt,
                "summary": summary,
            }
        )

    return normalized_items


def is_excluded(title: str, summary: str, exclude_keywords: list[str]) -> bool:
    haystack = unicodedata.normalize("NFKC", f"{title} {summary}").lower()
    for kw in exclude_keywords:
        tokens = [t.strip().lower() for t in unicodedata.normalize("NFKC", kw).split() if t.strip()]
        if tokens and all(tok in haystack for tok in tokens):
            return True
    return False


def is_tax_relevant(title: str, summary: str, relevance_keywords: list[str]) -> bool:
    haystack = unicodedata.normalize("NFKC", f"{title} {summary}").lower()
    for kw in relevance_keywords:
        if unicodedata.normalize("NFKC", kw).lower() in haystack:
            return True
    return False


def classify_genre(
    title: str,
    summary: str,
    source: str,
    genres_cfg: list[dict[str, Any]],
    hint_genre: str | None = None,
) -> tuple[str, bool]:
    """
    7ジャンルに分類する。①〜④（priority=True）を重点ジャンルとして優先判定する。
    """
    title_norm = unicodedata.normalize("NFKC", title).lower()
    body_norm = unicodedata.normalize("NFKC", f"{title} {summary} {source}").lower()

    priority_scores: list[tuple[int, int, str]] = []
    other_scores: list[tuple[int, int, str]] = []

    for idx, g in enumerate(genres_cfg):
        score = 0
        for kw in g.get("keywords", []):
            kw_norm = unicodedata.normalize("NFKC", kw).lower()
            if not kw_norm:
                continue
            if kw_norm in title_norm:
                score += 3
            elif kw_norm in body_norm:
                score += 1
        if hint_genre and g["id"] == hint_genre and score > 0:
            score += 1

        entry = (score, -idx, g["id"])
        if g.get("priority", False):
            priority_scores.append(entry)
        else:
            other_scores.append(entry)

    best_priority = max(priority_scores, default=(0, 0, ""))
    best_other = max(other_scores, default=(0, 0, ""))

    # 重点ジャンルに1件以上ヒットしていれば優先（ただし非重点が圧倒的に強い場合のみ例外）
    if best_priority[0] >= 2 or (best_priority[0] >= 1 and best_other[0] < best_priority[0] + 4):
        return best_priority[2], True
    if best_other[0] >= 1:
        return best_other[2], False

    if hint_genre:
        is_prio = any(g["id"] == hint_genre and g.get("priority", False) for g in genres_cfg)
        return hint_genre, is_prio

    default_genre = genres_cfg[0]["id"] if genres_cfg else "徴収実務"
    default_prio = bool(genres_cfg[0].get("priority", True)) if genres_cfg else True
    return default_genre, default_prio


def classify_importance(
    title: str,
    summary: str,
    source: str,
    is_priority_genre: bool,
    is_official_feed: bool,
    rules: dict[str, Any],
) -> str:
    """重要 / 参考 / 一般 の3段階で判定する。"""
    text_norm = unicodedata.normalize("NFKC", f"{title} {summary}").lower()
    source_norm = unicodedata.normalize("NFKC", source).lower()

    official_sources = [unicodedata.normalize("NFKC", s).lower() for s in rules.get("official_sources", [])]
    high_kws = [unicodedata.normalize("NFKC", k).lower() for k in rules.get("high_impact_keywords", [])]
    ref_kws = [unicodedata.normalize("NFKC", k).lower() for k in rules.get("reference_keywords", [])]

    is_official = is_official_feed or any(s in source_norm for s in official_sources)
    high_hits = sum(1 for k in high_kws if k in text_norm)
    ref_hits = sum(1 for k in ref_kws if k in text_norm)

    if is_official and (is_priority_genre or high_hits >= 1):
        return "重要"
    if is_priority_genre and high_hits >= 1:
        return "重要"
    if high_hits >= 2:
        return "重要"
    if is_priority_genre or high_hits >= 1 or ref_hits >= 2 or is_official:
        return "参考"
    return "一般"


def build_google_news_url(query: str) -> str:
    params = urllib.parse.urlencode(
        {
            "q": query,
            "hl": "ja",
            "gl": "JP",
            "ceid": "JP:ja",
        }
    )
    return f"https://news.google.com/rss/search?{params}"


def sanitize_ai_comment(raw_text: str) -> str | None:
    text = strip_html_completely(raw_text)
    text = text.strip("「」『』\"' \n\r\t")
    text = re.sub(r"^(参考コメント|コメント|実務視点|実務の視点|実務への影響|ポイント)[:：]\s*", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) < 20:
        return None
    for forbidden in FORBIDDEN_AI_PHRASES:
        if forbidden in text:
            logger.warning("AIコメントに禁止表現が含まれたため破棄しました。")
            return None
    if len(text) > 160:
        text = truncate_text(text, 150)
    return text


def call_gemini_for_comment(
    item: dict[str, Any],
    api_key: str,
    model_candidates: list[str],
    ai_cfg: dict[str, Any],
) -> tuple[str | None, str | None, bool]:
    """
    Gemini API RESTエンドポイントを標準ライブラリのみで呼び出す。
    戻り値: (comment_text, used_model, should_stop_remaining)
    """
    prompt = (
        "あなたは日本の地方税・国税の徴税・滞納整理実務に詳しい有識者です。\n"
        "以下の公開ニュースのメタ情報のみをもとに、徴税・滞納整理の現場担当者に向けて"
        "「日々の実務にどう影響してくるか（窓口対応・分納や猶予の案内・財産調査・差押えや公売の手続・法令解釈・庁内運用などのどこに影響や見直し・確認ポイントが生じ得るか）」"
        "を1〜2文（80〜130字程度）で具体的に述べてください。\n\n"
        "【厳守事項】\n"
        "- 単なる記事内容の要約や言い換えにとどめず、必ず「現場実務への影響・確認すべき点」の観点で書くこと。\n"
        "- 元情報に書かれていない事実の断定・創作・過度な推測はせず、「〜への影響が考えられます」「〜の確認が必要になりそうです」等の慎重な表現を用いること。\n"
        "- アプリ開発、システム改善案、ツール導入などの提案を一切書かないこと。\n"
        "- 大げさな煽り表現、感嘆符（！）、絵文字、箇条書き、前置き（「コメント：」「実務への影響：」等）を使わないこと。\n"
        "- 落ち着いた実務専門家のトーン（です・ます調）で本文のみを出力すること。\n\n"
        f"ジャンル: {item['genre']}\n"
        f"配信元: {item['source']}\n"
        f"見出し: {item['title']}\n"
        f"RSS概要: {item['summary'] or '（記載なし）'}\n"
    )

    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": float(ai_cfg.get("temperature", 0.25)),
            "maxOutputTokens": int(ai_cfg.get("max_output_tokens", 220)),
        },
    }
    body_bytes = json.dumps(payload).encode("utf-8")
    timeout = int(ai_cfg.get("timeout_seconds", 25))

    if not api_key.isascii():
        logger.warning("GEMINI_API_KEY に半角ASCII以外の文字が含まれているため、AIコメント生成をスキップします。")
        return None, None, True

    for model_name in model_candidates:
        endpoint = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{urllib.parse.quote(model_name, safe='')}:generateContent"
        )
        req = urllib.request.Request(
            endpoint,
            data=body_bytes,
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "x-goog-api-key": api_key,
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                resp_data = json.loads(resp.read().decode("utf-8"))
            candidates = resp_data.get("candidates") or []
            if not candidates:
                logger.warning("Gemini応答にcandidatesが空でした (model=%s)", model_name)
                return None, None, False
            parts = candidates[0].get("content", {}).get("parts") or []
            raw_text = "".join(str(p.get("text", "")) for p in parts)
            cleaned = sanitize_ai_comment(raw_text)
            return cleaned, model_name, False

        except urllib.error.HTTPError as e:
            status = e.code
            if status == 404:
                logger.warning("モデル %s が利用不可(404)のためフォールバックを試行します。", model_name)
                continue
            if status in (400, 401, 403):
                logger.warning("Gemini API認証/キー形式エラー(%s)のため、残りのAIコメント生成をスキップします。", status)
                return None, None, True
            if status == 429:
                logger.warning("Gemini APIのレート制限/上限(429)に到達したため、残りのAIコメント生成をスキップします。")
                return None, None, True
            logger.warning("Gemini API HTTPエラー(%s, model=%s): スキップして継続します。", status, model_name)
            return None, None, False
        except Exception as e:
            logger.warning("Gemini API呼出エラー(model=%s): %s", model_name, e)
            return None, None, False

    return None, None, False


def load_existing_items(output_path: Path) -> dict[str, dict[str, Any]]:
    """既存の data/news.json からサンプル以外の記事を読み込み、IDで引ける辞書を返す。"""
    if not output_path.exists():
        return {}
    try:
        data = load_json(output_path)
    except (OSError, json.JSONDecodeError) as e:
        logger.warning("既存 %s の読み込みに失敗しました: %s", output_path, e)
        return {}

    existing: dict[str, dict[str, Any]] = {}
    for item in data.get("items", []):
        if item.get("is_sample"):
            continue
        item_id = item.get("id")
        if item_id:
            existing[item_id] = item
    return existing


def main() -> int:
    parser = argparse.ArgumentParser(description="徴税 NEWS まとめ ニュース自動収集スクリプト")
    parser.add_argument(
        "--config",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "config" / "sources.json",
        help="設定ファイルへのパス",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "data" / "news.json",
        help="出力JSONファイルへのパス",
    )
    parser.add_argument("--skip-ai", action="store_true", help="AI参考コメント生成をスキップする")
    parser.add_argument("--dry-run", action="store_true", help="ファイルへ書き込まず件数のみ確認する")
    args = parser.parse_args()

    config = load_json(args.config)
    site_cfg = config.get("site", {})
    ai_cfg = config.get("ai_comment", {})
    genres_cfg = config.get("genres", [])
    importance_rules = config.get("importance_rules", {})
    exclude_keywords = config.get("exclude_keywords", [])
    relevance_keywords = config.get("tax_relevance_keywords", [])

    timeout = int(site_cfg.get("request_timeout_seconds", 15))
    user_agent = str(site_cfg.get("user_agent", "ChozeiNewsNavi/2.0"))
    max_summary_len = int(site_cfg.get("max_summary_length", 160))
    retention_days = int(site_cfg.get("retention_days", 30))
    max_items = int(site_cfg.get("max_items", 150))

    now_jst = dt.datetime.now(JST)
    cutoff_dt = now_jst - dt.timedelta(days=retention_days)

    sources_attempted = 0
    sources_succeeded = 0
    raw_collected: list[dict[str, Any]] = []

    # 1. 直接登録されたRSSフィードから収集
    for feed in config.get("rss_feeds", []):
        if not feed.get("enabled", True):
            continue
        sources_attempted += 1
        feed_name = feed.get("name", feed.get("url", "RSS"))
        try:
            xml_bytes = fetch_url_bytes(feed["url"], timeout=timeout, user_agent=user_agent)
            parsed_entries = parse_feed_xml(
                xml_bytes,
                default_source=feed.get("source_label", feed_name),
                is_google_news=False,
                max_summary_len=max_summary_len,
            )
            sources_succeeded += 1
            for entry in parsed_entries:
                if feed.get("tax_filter_required") and not is_tax_relevant(
                    entry["title"], entry["summary"], relevance_keywords
                ):
                    continue
                entry["_official"] = bool(feed.get("official", False))
                entry["_hint_genre"] = feed.get("default_genre")
                raw_collected.append(entry)
            logger.info("RSS取得成功: %s (%d件)", feed_name, len(parsed_entries))
        except Exception as e:
            logger.warning("RSS取得失敗（スキップして継続）: %s -> %s", feed_name, e)

    # 2. GoogleニュースRSS検索クエリから収集
    for q_cfg in config.get("google_news_queries", []):
        if not q_cfg.get("enabled", True):
            continue
        sources_attempted += 1
        q_name = q_cfg.get("name", q_cfg.get("query", "Googleニュース"))
        gnews_url = build_google_news_url(q_cfg["query"])
        try:
            xml_bytes = fetch_url_bytes(gnews_url, timeout=timeout, user_agent=user_agent)
            parsed_entries = parse_feed_xml(
                xml_bytes,
                default_source="",
                is_google_news=True,
                max_summary_len=max_summary_len,
            )
            sources_succeeded += 1
            for entry in parsed_entries:
                entry["_official"] = False
                entry["_hint_genre"] = q_cfg.get("hint_genre")
                raw_collected.append(entry)
            logger.info("Googleニュース取得成功: %s (%d件)", q_name, len(parsed_entries))
        except Exception as e:
            logger.warning("Googleニュース取得失敗（スキップして継続）: %s -> %s", q_name, e)

    # 全件失敗または0件異常時は既存 data/news.json を上書き保護
    if sources_succeeded == 0 or len(raw_collected) == 0:
        logger.error(
            "有効な記事を取得できませんでした (成功ソース=%d/%d, 取得件数=%d)。既存データを保護して終了します。",
            sources_succeeded,
            sources_attempted,
            len(raw_collected),
        )
        return 0

    existing_by_id = load_existing_items(args.output)
    existing_by_title = {
        normalize_title_for_dedup(item.get("title", "")): item
        for item in existing_by_id.values()
        if item.get("title")
    }

    seen_urls: set[str] = set()
    seen_titles: set[str] = set()
    merged_items: list[dict[str, Any]] = []

    def add_item_if_unique(item: dict[str, Any]) -> bool:
        norm_url = normalize_url_for_dedup(item["url"])
        norm_title = normalize_title_for_dedup(item["title"])
        if not norm_title:
            return False
        if norm_url in seen_urls or norm_title in seen_titles:
            return False
        seen_urls.add(norm_url)
        seen_titles.add(norm_title)
        merged_items.append(item)
        return True

    new_item_ids: set[str] = set()

    # 新着アイテムを処理・分類
    for entry in raw_collected:
        title = entry["title"]
        summary = entry["summary"]
        source = entry["source"]
        url = entry["url"]

        if is_excluded(title, summary, exclude_keywords):
            continue

        published_dt: dt.datetime = entry["published_dt"] or now_jst
        if published_dt < cutoff_dt:
            continue
        if published_dt > now_jst + dt.timedelta(days=1):
            published_dt = now_jst

        norm_url = normalize_url_for_dedup(url)
        norm_title = normalize_title_for_dedup(title)
        item_id = make_article_id(norm_url, norm_title)

        prev = existing_by_id.get(item_id) or existing_by_title.get(norm_title)
        genre, is_priority_genre = classify_genre(
            title=title,
            summary=summary,
            source=source,
            genres_cfg=genres_cfg,
            hint_genre=entry.get("_hint_genre"),
        )
        importance = classify_importance(
            title=title,
            summary=summary,
            source=source,
            is_priority_genre=is_priority_genre,
            is_official_feed=bool(entry.get("_official", False)),
            rules=importance_rules,
        )

        record: dict[str, Any] = {
            "id": prev["id"] if prev else item_id,
            "title": title,
            "source": source,
            "url": url,
            "published_at": published_dt.isoformat(timespec="seconds"),
            "summary": summary,
            "genre": genre,
            "is_priority_genre": is_priority_genre,
            "importance": importance,
            "ai_comment": prev.get("ai_comment") if prev else None,
            "ai_comment_model": prev.get("ai_comment_model") if prev else None,
            "ai_comment_generated_at": prev.get("ai_comment_generated_at") if prev else None,
            "is_sample": False,
        }

        if add_item_if_unique(record) and not prev:
            new_item_ids.add(record["id"])

    # 既存の保持期間内アイテムを引き継ぐ（既存AIコメントも保持）
    for prev in existing_by_id.values():
        prev_dt = parse_datetime(prev.get("published_at"))
        if prev_dt and prev_dt < cutoff_dt:
            continue
        safe_url = validate_http_url(prev.get("url"))
        if not safe_url:
            continue
        cleaned_prev = {
            "id": prev["id"],
            "title": strip_html_completely(prev.get("title", "")),
            "source": strip_html_completely(prev.get("source", "公開情報")),
            "url": safe_url,
            "published_at": (prev_dt or now_jst).isoformat(timespec="seconds"),
            "summary": truncate_text(strip_html_completely(prev.get("summary", "")), max_summary_len),
            "genre": prev.get("genre", "徴収実務"),
            "is_priority_genre": bool(prev.get("is_priority_genre", False)),
            "importance": prev.get("importance", "一般"),
            "ai_comment": prev.get("ai_comment"),
            "ai_comment_model": prev.get("ai_comment_model"),
            "ai_comment_generated_at": prev.get("ai_comment_generated_at"),
            "is_sample": False,
        }
        add_item_if_unique(cleaned_prev)

    if len(merged_items) == 0:
        logger.error("フィルタ・保持期間処理後の記事が0件となったため、既存データを保護して終了します。")
        return 0

    # 新しい順にソートし上限件数で切り詰め
    merged_items.sort(key=lambda x: x["published_at"], reverse=True)
    merged_items = merged_items[:max_items]

    # 3. AIによる「実務視点の参考コメント」付与（無料枠・安全設計）
    ai_generated_count = 0
    ai_skipped_reason: str | None = None
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    ai_enabled = bool(ai_cfg.get("enabled", True)) and not args.skip_ai

    if not ai_enabled:
        ai_skipped_reason = "disabled"
    elif not api_key:
        ai_skipped_reason = "api_key_not_set"
        logger.info("GEMINI_API_KEY が未設定のため、AI参考コメントなしで更新を継続します。")
    else:
        max_per_day = int(ai_cfg.get("max_per_day", 10))
        target_importance = set(ai_cfg.get("target_importance", ["重要"]))
        today_str = now_jst.strftime("%Y-%m-%d")

        # 本日すでに生成済みの件数をカウントし、日次上限を厳守
        already_generated_today = sum(
            1
            for item in merged_items
            if item.get("ai_comment")
            and str(item.get("ai_comment_generated_at") or "").startswith(today_str)
        )
        remaining_quota = max(0, max_per_day - already_generated_today)

        env_model = os.environ.get("GEMINI_MODEL", "").strip()
        model_candidates: list[str] = []
        if env_model:
            model_candidates.append(env_model)
        primary_model = str(ai_cfg.get("model", "gemini-3.5-flash-lite")).strip()
        if primary_model and primary_model not in model_candidates:
            model_candidates.append(primary_model)
        for fb in ai_cfg.get("fallback_models", []):
            fb_str = str(fb).strip()
            if fb_str and fb_str not in model_candidates:
                model_candidates.append(fb_str)

        interval_sec = float(ai_cfg.get("request_interval_seconds", 1.5))

        # 対象: コメント未生成 かつ 対象重要度（重要）の記事（新着優先）
        targets = [
            item
            for item in merged_items
            if not item.get("ai_comment") and item.get("importance") in target_importance
        ]
        targets.sort(key=lambda x: (x["id"] not in new_item_ids, x["published_at"]), reverse=False)
        # 新着を前にしつつ新しい日付順にするため2段階で整列
        targets.sort(key=lambda x: x["published_at"], reverse=True)
        targets.sort(key=lambda x: 0 if x["id"] in new_item_ids else 1)

        for idx, item in enumerate(targets[:remaining_quota]):
            if idx > 0 and interval_sec > 0:
                time.sleep(interval_sec)
            comment, used_model, should_stop = call_gemini_for_comment(
                item=item,
                api_key=api_key,
                model_candidates=model_candidates,
                ai_cfg=ai_cfg,
            )
            if comment:
                item["ai_comment"] = comment
                item["ai_comment_model"] = used_model
                item["ai_comment_generated_at"] = now_jst.isoformat(timespec="seconds")
                ai_generated_count += 1
                logger.info("AI参考コメント付与 (%d/%d): %s", ai_generated_count, remaining_quota, item["title"][:36])
            if should_stop:
                ai_skipped_reason = "api_limit_or_auth_error"
                break

    output_payload = {
        "site_name": site_cfg.get("name", "徴税 NEWS まとめ"),
        "updated_at": now_jst.isoformat(timespec="seconds"),
        "is_sample_data": False,
        "item_count": len(merged_items),
        "source_stats": {
            "attempted": sources_attempted,
            "succeeded": sources_succeeded,
        },
        "ai_stats": {
            "generated_this_run": ai_generated_count,
            "total_with_comment": sum(1 for item in merged_items if item.get("ai_comment")),
            "status": ai_skipped_reason or "ok",
        },
        "genres": [
            {
                "id": g["id"],
                "label": g["label"],
                "priority": bool(g.get("priority", False)),
                "description": g.get("description", ""),
            }
            for g in genres_cfg
        ],
        "items": merged_items,
    }

    if args.dry_run:
        logger.info(
            "[DRY-RUN] 取得完了: 記事=%d件 (重要=%d, 参考=%d, 一般=%d), AI生成=%d件",
            len(merged_items),
            sum(1 for i in merged_items if i["importance"] == "重要"),
            sum(1 for i in merged_items if i["importance"] == "参考"),
            sum(1 for i in merged_items if i["importance"] == "一般"),
            ai_generated_count,
        )
        return 0

    save_json_atomic(args.output, output_payload)
    logger.info(
        "更新完了: %s へ %d 件を出力しました（AI参考コメント新規付与: %d件）",
        args.output,
        len(merged_items),
        ai_generated_count,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
