"""Resolve Mod IDs and search Steam Workshop (67,000+ built-in Mod ID index + live Steam API)."""
import gzip
from html import unescape
import json
from pathlib import Path
import re
import threading
from urllib.parse import urlencode
from urllib.request import Request, urlopen

SEED_PATH = Path(__file__).resolve().parents[1] / 'crates/core/data/mod-index.json.gz'
_SEED_LOCK = threading.Lock()
_SEED_BY_ID = None
_SEED_BY_LOWER = None
_SEED_ITEMS = None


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


def request(url, data=None, timeout=10):
    req = Request(url, data=data, headers={'User-Agent': 'PZ Mod Planner/1.1'})
    with urlopen(req, timeout=timeout) as reply:
        return reply.read(4_000_000).decode('utf-8', errors='replace')


def fetch_published_details(item_ids):
    """Query Steam Web API GetPublishedFileDetails (accessible without API key or login)."""
    clean = [str(i) for i in dict.fromkeys(item_ids) if re.fullmatch(r'[0-9]{1,20}', str(i))][:80]
    if not clean:
        return {}
    body = {'itemcount': len(clean), **{f'publishedfileids[{i}]': v for i, v in enumerate(clean)}}
    try:
        raw = request(
            'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/',
            urlencode(body).encode(),
            timeout=8
        )
        reply = json.loads(raw)
    except Exception:
        return {}
    details = {}
    for row in reply.get('response', {}).get('publishedfiledetails', []):
        wid = str(row.get('publishedfileid', ''))
        if not wid:
            continue
        if row.get('result') != 1 or row.get('banned') == 1 or str(row.get('consumer_app_id', '108600')) != '108600':
            details[wid] = {'gone': True}
            continue
        subs = int(row.get('subscriptions', 0) or 0)
        fsize = int(row.get('file_size', 0) or 0)
        details[wid] = {
            'gone': False,
            'title': row.get('title') or f'Workshop {wid}',
            'subscriptions': subs,
            'fileSize': fsize,
            'previewUrl': row.get('preview_url', ''),
            'description': row.get('description', ''),
            'updated': int(row.get('time_updated', 0) or 0)
        }
    return details


def extract_declared_mod_ids(description):
    raw = unescape(description or '')
    plain = re.sub(r'<br\s*/?>', '\n', raw, flags=re.I)
    plain = re.sub(r'\[/?[^\]]{1,24}\]|<[^>]*>', '', plain, flags=re.I)
    found = []
    for line in re.findall(r'(?im)^\s*(?:Mod\s*IDs?|模组\s*ID)\s*[:：]\s*([^\r\n]+)', plain):
        for m in re.split(r'[;,/]+', line):
            val = m.strip().lstrip('\\')
            if val and val not in found:
                found.append(val)
    return found


def find_candidates(mod, parents=(), local_known=()):
    """Resolve an internal Mod ID to ranked Steam Workshop candidates."""
    mod = (mod or '').strip().lstrip('\\')
    if not mod:
        return []

    by_id, by_lower, seed_items = _load_seed()
    candidate_Order = []
    subs_hint = {}
    mod_ids_hint = {}

    def add_cand(wid, subs=0, mids=None):
        wid = str(wid)
        if not re.fullmatch(r'[0-9]{1,20}', wid):
            return
        if wid not in candidate_Order:
            candidate_Order.append(wid)
        if subs > subs_hint.get(wid, 0):
            subs_hint[wid] = subs
        if mids:
            mod_ids_hint[wid] = list(mids)

    # 1. Local known Workshop mappings
    for wid in local_known or []:
        s_entry = seed_items.get(str(wid), {})
        add_cand(wid, int(s_entry.get('s', 0)), s_entry.get('i', [mod]))

    # 2. Offline 67,030-item built-in Workshop Mod ID Seed Index (exact then case-insensitive)
    for wid, subs in by_id.get(mod, [])[:12]:
        add_cand(wid, subs, seed_items.get(wid, {}).get('i', [mod]))
    if not candidate_Order:
        for wid, subs, real_id in by_lower.get(mod.lower(), [])[:12]:
            add_cand(wid, subs, seed_items.get(wid, {}).get('i', [real_id]))

    # 3. Live fallback for brand-new Workshop items not yet in the offline seed
    if not candidate_Order:
        parent_reqs = set()
        for item in (parents or [])[:8]:
            if not re.fullmatch(r'[0-9]{1,20}', str(item)):
                continue
            try:
                html = request('https://steamcommunity.com/sharedfiles/filedetails/?id=' + str(item), timeout=7)
                section = re.search(r'id="RequiredItems"(.*?)(?:<script|class="(?:rightDetailsBlock|workshopItemDescription))', html, re.S)
                if section:
                    parent_reqs.update(re.findall(r'filedetails/\?id=(\d+)', section[1]))
            except Exception:
                continue
        live_ids = list(parent_reqs)[:40]
        if not live_ids:
            try:
                html = unescape(request('https://steamcommunity.com/workshop/browse/?' + urlencode({
                    'appid': 108600, 'searchtext': mod, 'browsesort': 'textsearch'
                }), timeout=8))
                live_ids = list(dict.fromkeys(re.findall(r'(?:filedetails/\?id=|publishedfileid["=:\s]+)(\d{7,20})', html)))[:30]
            except Exception:
                live_ids = []
        if live_ids:
            details = fetch_published_details(live_ids)
            for wid in live_ids:
                d = details.get(wid)
                if not d or d.get('gone'):
                    continue
                declared = extract_declared_mod_ids(d.get('description', ''))
                title_low = d.get('title', '').lower()
                if any(x.lower() == mod.lower() for x in declared) or mod.lower() in title_low:
                    add_cand(wid, d.get('subscriptions', 0), declared or [mod])

    if not candidate_Order:
        return []

    # 4. Enrich candidates via Steam API (gracefully keeps offline seed info if offline!)
    details = fetch_published_details(candidate_Order[:15])
    results = []
    for wid in candidate_Order[:15]:
        d = details.get(wid)
        if d and d.get('gone'):
            continue
        subs = d['subscriptions'] if d and d.get('subscriptions') else subs_hint.get(wid, 0)
        title = d['title'] if d and d.get('title') else f'{mod} (Workshop #{wid})'
        results.append({
            'item': wid,
            'title': title,
            'subscriptions': subs,
            'fileSize': d.get('fileSize', 0) if d else 0,
            'modIds': mod_ids_hint.get(wid, [mod])
        })
    results.sort(key=lambda r: r['subscriptions'], reverse=True)
    return results[:8]


def search_workshop(query):
    """Search Workshop by Workshop URL/ID, Mod ID (67k offline index), or keyword."""
    q = (query or '').strip()
    if not q:
        return []

    # Direct Workshop URL or numeric Workshop ID
    url_match = re.search(r'(?:\?id=|/filedetails/)(\d{6,20})', q)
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
        # Exact Mod ID match first
        for wid, subs, real_id in by_lower.get(q_low, [])[:10]:
            push(wid, subs, seed_items.get(wid, {}).get('i', [real_id]))
        # Substring Mod ID match across the 67,030-item seed index (fast in-memory scan)
        if len(matched_wids) < 15:
            partial = []
            for low_id, entries in by_lower.items():
                if q_low in low_id and low_id != q_low:
                    wid, subs, real_id = entries[0]
                    partial.append((subs, wid, seed_items.get(wid, {}).get('i', [real_id])))
            partial.sort(key=lambda x: x[0], reverse=True)
            for subs, wid, mids in partial[:15]:
                push(wid, subs, mids)
        # Live Steam Workshop text search supplement when offline index has few matches
        if len(matched_wids) < 5:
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
