"""Resolve Mod IDs and search Steam Workshop (67k offline index + merged single-batch API + 429 breaker)."""
import gzip
from html import unescape
import json
from pathlib import Path
import re
import threading
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

SEED_PATH = Path(__file__).resolve().parents[1] / 'crates/core/data/mod-index.json.gz'
_SEED_LOCK = threading.Lock()
_SEED_BY_ID = None
_SEED_BY_LOWER = None
_SEED_ITEMS = None

_CACHE_LOCK = threading.Lock()
_DETAILS_CACHE = {}  # wid -> (timestamp, detail_dict)
_WEB_HTML_CACHE = {}  # url -> (timestamp, html_str)
_RATE_LIMITED_UNTIL = 0.0
CACHE_TTL = 900.0  # 15 minutes


def clean_mod_token(token):
    """Strip accidental repeated prefixes like 'require=DylansTiles' or leading backslashes."""
    s = (token or '').strip()
    s = re.sub(r'^(?:require|incompatible(?:mods)?|load(?:mod)?(?:after|before))\s*=\s*', '', s, flags=re.I)
    return s.strip().strip('"\'').lstrip('\\').strip()


def _load_seed():
    global _SEED_BY_ID, _SEED_BY_LOWER, _SEED_ITEMS
    if _SEED_BY_ID is not None:
        return _SEED_BY_ID, _SEED_BY_LOWER, _SEED_ITEMS
    with _SEED_LOCK:
        if _SEED_BY_ID is not None:
            return _SEED_BY_ID, _SEED_BY_LOWER, _SEED_ITEMS
        by_id = {}
        by_lower = {}
        items_meta = {}
        if SEED_PATH.is_file():
            try:
                with gzip.open(SEED_PATH, 'rt', encoding='utf-8') as f:
                    raw = json.load(f)
                items_meta = raw.get('items', {})
                sorted_items = sorted(
                    items_meta.items(),
                    key=lambda kv: int(kv[1].get('s', 0)),
                    reverse=True
                )
                for wid, entry in sorted_items:
                    subs = int(entry.get('s', 0))
                    for mid in entry.get('i', []):
                        by_id.setdefault(mid, []).append((wid, subs))
                        by_lower.setdefault(mid.lower(), []).append((wid, subs, mid))
            except Exception:
                pass
        _SEED_BY_ID, _SEED_BY_LOWER, _SEED_ITEMS = by_id, by_lower, items_meta
        return _SEED_BY_ID, _SEED_BY_LOWER, _SEED_ITEMS


def request(url, data=None, timeout=8):
    global _RATE_LIMITED_UNTIL
    now = time.monotonic()
    if data is None:
        with _CACHE_LOCK:
            cached = _WEB_HTML_CACHE.get(url)
            if cached and now - cached[0] < CACHE_TTL:
                return cached[1]
    if 'steamcommunity.com' in url and now < _RATE_LIMITED_UNTIL:
        raise OSError('Steam 网页访问冷却中，已自动切换为本地索引模式')
    req = Request(url, data=data, headers={'User-Agent': 'PZ Mod Planner/1.2'})
    try:
        with urlopen(req, timeout=timeout) as reply:
            text = reply.read(4_000_000).decode('utf-8', errors='replace')
        if data is None:
            with _CACHE_LOCK:
                _WEB_HTML_CACHE[url] = (time.monotonic(), text)
        return text
    except HTTPError as err:
        if err.code == 429:
            _RATE_LIMITED_UNTIL = time.monotonic() + 120.0
        raise


def fetch_published_details(item_ids):
    """Query Steam Web API in ONE merged batch request (up to 100 IDs at once) with 15-min cache."""
    clean = [str(i) for i in dict.fromkeys(item_ids) if re.fullmatch(r'[0-9]{1,20}', str(i))]
    if not clean:
        return {}
    now = time.monotonic()
    result = {}
    missing = []
    with _CACHE_LOCK:
        for wid in clean:
            hit = _DETAILS_CACHE.get(wid)
            if hit and now - hit[0] < CACHE_TTL:
                result[wid] = hit[1]
            else:
                missing.append(wid)

    # Batch into chunks of up to 95 IDs per single HTTP POST
    for start in range(0, len(missing), 95):
        chunk = missing[start:start + 95]
        body = {'itemcount': len(chunk), **{f'publishedfileids[{i}]': v for i, v in enumerate(chunk)}}
        try:
            raw = request(
                'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/',
                urlencode(body).encode(),
                timeout=8
            )
            reply = json.loads(raw)
        except Exception:
            break
        parsed_batch = {}
        for row in reply.get('response', {}).get('publishedfiledetails', []):
            wid = str(row.get('publishedfileid', ''))
            if not wid:
                continue
            if row.get('result') != 1 or row.get('banned') == 1 or str(row.get('consumer_app_id', '108600')) != '108600':
                parsed_batch[wid] = {'gone': True}
                continue
            parsed_batch[wid] = {
                'gone': False,
                'title': row.get('title') or f'Workshop {wid}',
                'subscriptions': int(row.get('subscriptions', 0) or 0),
                'fileSize': int(row.get('file_size', 0) or 0),
                'previewUrl': row.get('preview_url', ''),
                'description': row.get('description', ''),
                'updated': int(row.get('time_updated', 0) or 0)
            }
        stamp = time.monotonic()
        with _CACHE_LOCK:
            for wid, val in parsed_batch.items():
                _DETAILS_CACHE[wid] = (stamp, val)
                result[wid] = val
    return result


def extract_declared_mod_ids(description):
    raw = unescape(description or '')
    plain = re.sub(r'<br\s*/?>', '\n', raw, flags=re.I)
    plain = re.sub(r'\[/?[^\]]{1,24}\]|<[^>]*>', '', plain, flags=re.I)
    found = []
    for line in re.findall(r'(?im)^\s*(?:Mod\s*IDs?|模组\s*ID)\s*[:：]\s*([^\r\n]+)', plain):
        for m in re.split(r'[;,/]+', line):
            val = clean_mod_token(m)
            if val and val not in found:
                found.append(val)
    return found


def _collect_seed_candidates(mod, local_known, by_id, by_lower, seed_items):
    cand_order = []
    subs_hint = {}
    mids_hint = {}

    def add_cand(wid, subs=0, mids=None):
        wid = str(wid)
        if not re.fullmatch(r'[0-9]{1,20}', wid):
            return
        if wid not in cand_order:
            cand_order.append(wid)
        if subs > subs_hint.get(wid, 0):
            subs_hint[wid] = subs
        if mids:
            mids_hint[wid] = list(mids)

    for wid in local_known or []:
        s_entry = seed_items.get(str(wid), {})
        add_cand(wid, int(s_entry.get('s', 0)), s_entry.get('i', [mod]))
    for wid, subs in by_id.get(mod, [])[:6]:
        add_cand(wid, subs, seed_items.get(wid, {}).get('i', [mod]))
    if not cand_order:
        for wid, subs, real_id in by_lower.get(mod.lower(), [])[:6]:
            add_cand(wid, subs, seed_items.get(wid, {}).get('i', [real_id]))
    return cand_order, subs_hint, mids_hint


def resolve_missing_batch(entries, local_known_map=None):
    """
    Resolve multiple missing Mod IDs using ONE merged Steam Web API request!
    Avoids per-mod HTTP loops and automatically trips circuit breaker on HTTP 429.
    """
    local_known_map = local_known_map or {}
    by_id, by_lower, seed_items = _load_seed()
    per_mod = []
    all_wids = []
    live_fallback_budget = 2  # At most 2 live web searches per batch if missing from 67k seed

    for entry in entries:
        raw_id = entry.get('id', '')
        mod = clean_mod_token(raw_id)
        parents = entry.get('parents', [])
        cands, subs_hint, mids_hint = _collect_seed_candidates(
            mod, local_known_map.get(mod, []), by_id, by_lower, seed_items
        )
        # Only try live web search if completely absent from 67k seed AND budget remains AND not rate-limited
        if not cands and live_fallback_budget > 0 and time.monotonic() >= _RATE_LIMITED_UNTIL:
            live_fallback_budget -= 1
            live_ids = []
            for p_item in (parents or [])[:2]:
                if not re.fullmatch(r'[0-9]{1,20}', str(p_item)):
                    continue
                try:
                    html = request('https://steamcommunity.com/sharedfiles/filedetails/?id=' + str(p_item), timeout=5)
                    sec = re.search(r'id="RequiredItems"(.*?)(?:<script|class="(?:rightDetailsBlock|workshopItemDescription))', html, re.S)
                    if sec:
                        live_ids.extend(re.findall(r'filedetails/\?id=(\d+)', sec[1]))
                except Exception:
                    break
            if not live_ids and time.monotonic() >= _RATE_LIMITED_UNTIL:
                try:
                    html = unescape(request('https://steamcommunity.com/workshop/browse/?' + urlencode({
                        'appid': 108600, 'searchtext': mod, 'browsesort': 'textsearch'
                    }), timeout=5))
                    live_ids = list(dict.fromkeys(re.findall(r'(?:filedetails/\?id=|publishedfileid["=:\s]+)(\d{7,20})', html)))[:8]
                except Exception:
                    live_ids = []
            for wid in dict.fromkeys(live_ids):
                if wid not in cands:
                    cands.append(wid)

        for wid in cands[:6]:
            if wid not in all_wids:
                all_wids.append(wid)
        per_mod.append((raw_id, mod, cands[:6], subs_hint, mids_hint))

    # SINGLE merged Steam API call for the entire batch!
    details_map = fetch_published_details(all_wids)

    resolved_out = []
    for raw_id, mod, cands, subs_hint, mids_hint in per_mod:
        rows = []
        for wid in cands:
            d = details_map.get(wid)
            if d and d.get('gone'):
                continue
            # If came from live fallback (not in subs_hint), verify declared Mod ID or title match
            if wid not in subs_hint and d:
                declared = extract_declared_mod_ids(d.get('description', ''))
                if not (any(x.lower() == mod.lower() for x in declared) or mod.lower() in d.get('title', '').lower()):
                    continue
            subs = d['subscriptions'] if d and d.get('subscriptions') else subs_hint.get(wid, 0)
            title = d['title'] if d and d.get('title') else f'{mod} (Workshop #{wid})'
            rows.append({
                'item': wid,
                'title': title,
                'subscriptions': subs,
                'fileSize': d.get('fileSize', 0) if d else 0,
                'modIds': mids_hint.get(wid, [mod])
            })
        rows.sort(key=lambda r: r['subscriptions'], reverse=True)
        resolved_out.append({'id': raw_id, 'cleanId': mod, 'candidates': rows[:6]})
    return resolved_out


def find_candidates(mod, parents=(), local_known=()):
    res = resolve_missing_batch([{'id': mod, 'parents': parents}], {clean_mod_token(mod): local_known})
    return res[0]['candidates'] if res else []


def search_workshop(query):
    """Search Workshop by Workshop URL/ID, Mod ID (67k offline index), or keyword using ONE merged API call."""
    q = clean_mod_token(query)
    if not q:
        return []
    url_match = re.search(r'(?:\?id=|/filedetails/)(\d{6,20})', query or '')
    direct_id = url_match[1] if url_match else (q if re.fullmatch(r'\d{6,20}', q) else None)
    by_id, by_lower, seed_items = _load_seed()

    matched_wids = []
    subs_map = {}
    mids_map = {}

    def push(wid, subs=0, mids=None):
        wid = str(wid)
        if wid not in matched_wids:
            matched_wids.append(wid)
        if subs > subs_map.get(wid, 0):
            subs_map[wid] = subs
        if mids:
            mids_map[wid] = list(mids)

    if direct_id:
        s_entry = seed_items.get(direct_id, {})
        push(direct_id, int(s_entry.get('s', 0)), s_entry.get('i', []))
    else:
        q_low = q.lower()
        for wid, subs, real_id in by_lower.get(q_low, [])[:10]:
            push(wid, subs, seed_items.get(wid, {}).get('i', [real_id]))
        if len(matched_wids) < 15:
            partial = []
            for low_id, entries in by_lower.items():
                if q_low in low_id and low_id != q_low:
                    wid, subs, real_id = entries[0]
                    partial.append((subs, wid, seed_items.get(wid, {}).get('i', [real_id])))
            partial.sort(key=lambda x: x[0], reverse=True)
            for subs, wid, mids in partial[:15]:
                push(wid, subs, mids)
        if len(matched_wids) < 5 and time.monotonic() >= _RATE_LIMITED_UNTIL:
            try:
                html = unescape(request('https://steamcommunity.com/workshop/browse/?' + urlencode({
                    'appid': 108600, 'searchtext': q, 'browsesort': 'textsearch'
                }), timeout=4))
                for wid in dict.fromkeys(re.findall(r'(?:filedetails/\?id=|publishedfileid["=:\s]+)(\d{7,20})', html)):
                    s_entry = seed_items.get(wid, {})
                    push(wid, int(s_entry.get('s', 0)), s_entry.get('i', []))
                    if len(matched_wids) >= 20:
                        break
            except Exception:
                pass

    if not matched_wids:
        return []

    details = fetch_published_details(matched_wids[:20])
    out = []
    for wid in matched_wids[:20]:
        d = details.get(wid)
        if d and d.get('gone'):
            continue
        mids = mids_map.get(wid) or (extract_declared_mod_ids(d.get('description', '')) if d else [])
        subs = d['subscriptions'] if d and d.get('subscriptions') else subs_map.get(wid, 0)
        title = d['title'] if d and d.get('title') else (', '.join(mids) if mids else f'Workshop #{wid}')
        out.append({
            'item': wid,
            'title': title,
            'subscriptions': subs,
            'fileSize': d.get('fileSize', 0) if d else 0,
            'modIds': mids
        })
    if not direct_id:
        out.sort(key=lambda r: (
            0 if any(m.lower() == q.lower() for m in r.get('modIds', [])) else 1,
            -r['subscriptions']
        ))
    return out[:15]
