"""Resolve an internal Mod ID only from explicit declarations on Steam for app 108600."""
from html import unescape
import json
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen

def request(url,data=None):
    with urlopen(Request(url,data=data,headers={'User-Agent':'PZ Mod Planner/1.0'}),timeout=20) as reply:
        return reply.read(4_000_000).decode('utf-8',errors='replace')

def find_candidates(mod,parents):
    items=set()
    for item in parents[:12]:
        if not re.fullmatch(r'[0-9]{1,20}',item):continue
        html=request('https://steamcommunity.com/sharedfiles/filedetails/?id='+item)
        section=re.search(r'id="RequiredItems"(.*?)(?:<script|class="(?:rightDetailsBlock|workshopItemDescription))',html,re.S)
        if section:items.update(re.findall(r'filedetails/\?id=(\d+)',section[1]))
    def matching(ids):
        if not ids:return []
        body={'itemcount':len(ids),**{f'publishedfileids[{i}]':v for i,v in enumerate(ids)}}
        reply=json.loads(request('https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/',urlencode(body).encode()))
        found=[]
        for row in reply['response'].get('publishedfiledetails',[]):
            if row.get('result')!=1 or str(row.get('consumer_app_id'))!='108600':continue
            raw=unescape(row.get('description',''))
            plain=re.sub(r'<br\s*/?>','\n',raw,flags=re.I)
            plain=re.sub(r'\[/?(?:b|i|u|code)\]|<[^>]*>','',plain,flags=re.I)
            if any(m.strip().lstrip(chr(92))==mod for line in re.findall(r'(?im)^\s*Mod\s*IDs?\s*:\s*([^\r\n]+)',plain) for m in re.split('[;,]',line)):
                found.append({'item':str(row['publishedfileid']),'title':row.get('title',mod)})
        return found
    found=matching(sorted(items)[:90])
    if found:return found
    html=unescape(request('https://steamcommunity.com/workshop/browse/?'+urlencode({'appid':108600,'searchtext':mod,'browsesort':'textsearch','search_text_target':1})))
    ids=list(dict.fromkeys(re.findall(r'(?:filedetails/\?id=|data-publishedfileid=")(\d+)',html)))
    return matching(ids[:40])
