import re
import unicodedata

VERSION = "rules-11"
SINGING_COLLECTION_TYPES = frozenset({"season", "series", "favorites"})
QUOTED_SONG = re.compile(r"《(?!\s{1,120}》)([^》]{1,120})》")
# English labels can touch Chinese text, as in "现场cover版".
ENGLISH_PERFORMER = re.compile(r"(?<![a-z])(?:fareeda|farida)(?![a-z])")
SINGING_SIGNAL = re.compile(
    r"歌切|翻唱|直播翻唱|清唱|弹唱|演唱|合唱|歌回|唱歌|纯享|歌曲|音乐合集|歌单"
    r"|(?<![a-z])(?:cover(?:s|ed|ing)?|acoustic(?:s|ally)?"
    r"|(?:acoustic|guitar|piano|vocal|song)covers?)(?![a-z])"
)
NON_SINGING_SIGNAL = re.compile(
    r"杂谈|聊天|打游戏|游戏实况|整活|鬼畜|反应|闲聊|(?<![a-z])(?:reactions?|memes?)(?![a-z])"
)


def normalize(value: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", value or "").casefold().split())


def normalize_performer(value: str) -> str:
    return normalize(value).replace("fareeda", "法里达").replace("farida", "法里达").replace("法里達", "法里达")


def is_singing_collection(source):
    return (source["source_type"] in SINGING_COLLECTION_TYPES
            and bool(source.get("singing_collection")) and source.get("verification_status") == "verified")


def curated_song_matcher(titles: set[str], multipart: bool):
    """Prepare one video's curated credits for lookup by part caption."""
    if not multipart or not titles:
        only_title = next(iter(titles)) if len(titles) == 1 else None
        return lambda caption: only_title

    by_title = {}
    for title in titles:
        key = normalize(title)
        # Distinct spellings with the same normalized text are ambiguous.
        by_title[key] = None if key in by_title else title
    return lambda caption: by_title.get(normalize(caption.strip().strip("《》")))


def song_title_and_quote(video_title, part_title, multipart, curated_song=None):
    text = part_title.strip() if multipart else video_title
    quote = QUOTED_SONG.search(text)
    title = quote.group(1).strip() if quote else text
    return curated_song or title, bool(quote)


def _has_chinese_credit(text):
    return "法里达" in text or "法里達" in text


def _names_performer(text):
    return _has_chinese_credit(text) or ENGLISH_PERFORMER.search(text) is not None


def mentions_performer(video, tags):
    title = QUOTED_SONG.sub(" ", video["title"])
    # A literal credit outside the song title avoids normalizing the full description and tags.
    if _has_chinese_credit(title):
        return True
    return _names_performer(normalize(" ".join([title, video.get("desc") or "", *tags])))


def matches_required_tags(source, tags):
    if source["source_type"] != "search":
        return True
    actual = {normalize(tag) for tag in tags}
    # A restored non-text requirement cannot match a video tag.
    return all(isinstance(tag, str) and normalize(tag) in actual for tag in source.get("required_tags", []))


def singing_in_title_or_tags(video, tags):
    # Singing keywords never span the spaces separating the title, caption and tags.
    return bool(SINGING_SIGNAL.search(normalize(" ".join([video["title"], *tags]))))


def classify(video, part, tags, source, *, curated_song=None, performer_mentioned=None, required_tags_match=None,
             shared_singing=None):
    title = video["title"]
    part_title = part.get("part", "")
    multipart = len(video["pages"]) > 1
    title_out, quoted = song_title_and_quote(title, part_title, multipart, curated_song)
    if required_tags_match is None:
        required_tags_match = matches_required_tags(source, tags)
    if not required_tags_match:
        return title_out, "needs_review", "搜索发现；视频实际标签未同时包含所需标签", VERSION
    if performer_mentioned is None:
        performer_mentioned = mentions_performer(video, tags)
    local = normalize(part_title if multipart else title)
    collection = is_singing_collection(source)
    if quoted or collection:
        singing_signal = True
    elif multipart and shared_singing is not None:
        singing_signal = shared_singing or bool(SINGING_SIGNAL.search(local))
    else:
        singing_signal = bool(SINGING_SIGNAL.search(normalize(title + " " + part_title + " " + " ".join(tags))))
    negative = bool(NON_SINGING_SIGNAL.search(local))
    if negative and quoted:
        # In a caption such as 法里达翻唱《Reaction》, the format label is outside the song title.
        outside_titles = QUOTED_SONG.sub(" ", local)
        if SINGING_SIGNAL.search(outside_titles):
            negative = bool(NON_SINGING_SIGNAL.search(outside_titles))
    if negative and not singing_signal:
        return title_out, "excluded", "标题表明是聊天、游戏或其他非歌唱内容", VERSION
    if negative:
        return title_out, "needs_review", "歌唱与非歌唱信号同时存在，需要人工确认", VERSION
    if curated_song:
        return curated_song, 'included', 'CLANNADOR 歌单收录；视频与分 P 已核对', VERSION
    if collection:
        return title_out, "included", "此片段属于已核对并标记为法里达歌唱合集的来源", VERSION
    if multipart and not performer_mentioned:
        # A caption can credit the singer outside the quoted song title.
        performer_mentioned = _names_performer(QUOTED_SONG.sub(" ", local))
    if performer_mentioned and (singing_signal or (multipart and QUOTED_SONG.search(title))):
        return title_out, "included", "法里达身份信号与歌名／歌唱信号同时存在", VERSION
    if not performer_mentioned:
        return title_out, "needs_review", "尚无足够证据确认演唱者是法里达", VERSION
    return title_out, "needs_review", "已发现法里达相关内容，尚未确认是歌唱片段", VERSION
