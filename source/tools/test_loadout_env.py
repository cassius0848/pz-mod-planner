"""Regression checks for transactional state, pinned content, preflight, crash parsing and DAG auto-bisect."""
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from loadout_env import Environments, FORMAT, parse_crash_clues, preflight_report, tree
from environment_server import diagnosis
from dependency_sources import find_candidates, resolve_missing_batch, search_workshop
from telemetry_tracer import configure_telemetry_dir, get_telemetry_store, trace_span


class Child:
    pid=100000
    code=None
    def poll(self):return self.code


VALID_ROSTER_LOG=(
    'LOG  : General     , 1700000000> Loading Mods\n'
    'LOG  : Mod         , 1700000001> loading Core\n'
    'LOG  : Mod         , 1700000002> loading Cars\n'
)


class EnvironmentTests(unittest.TestCase):
    def setUp(self):
        local_tmp=Path(__file__).resolve().parents[2]/'cache'/'tmp'
        local_tmp.mkdir(parents=True,exist_ok=True)
        self.tmp=tempfile.TemporaryDirectory(dir=local_tmp)
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        configure_telemetry_dir(self.root/'diag')
        self.addCleanup(lambda:get_telemetry_store().close())
        self.game=self.root/'game';self.game.mkdir()
        (self.game/'projectzomboid.jar').write_bytes(b'game')
        self.build={'version':'42.22','build':'test','gameJar':hashlib.sha256(b'game').hexdigest()}
        self.patch=patch('loadout_env.identity',return_value=(self.build,'42_00'));self.patch.start();self.addCleanup(self.patch.stop)
        self.env=Environments(self.root/'env',lambda:(self.game,[]))
        self.libs=self.root/'mods';self.libs.mkdir()
        self.env.game=self.game
        self.draft={'version':'42.22','order':['Core','Cars'],'maps':[],'rules':[],'sources':{}}
        for id in self.draft['order']:
            root=self.libs/id;(root/'42').mkdir(parents=True)
            (root/'42/mod.info').write_text('id='+id+'\nname='+id+' Mod'+('\nrequire=Core' if id=='Cars' else ''),encoding='utf-8')
            self.env.roots[id]=(root,'123');self.draft['sources'][id]=id

    def test_atomic_and_isolated(self):
        e=self.env;s=e.commit('生存',self.draft);key=s['active'];lock=e.lock(key)
        self.assertEqual(lock['format'],FORMAT)
        self.assertEqual(len(s['commits']),1)
        self.assertEqual(e.commit('另一个玩法',lock,True)['active'],key)
        with self.assertRaises(ValueError):e.commit('生存',dict(self.draft,order=['Cars']))
        self.assertEqual(e.state('生存')['active'],key)
        src=self.libs/'Cars/42/mod.info';src.write_text('id=Cars\nname=Cars Mod\nrequire=Core\ndescription=updated',encoding='utf-8')
        self.assertNotEqual(tree(src.parents[1]),lock['packages']['Cars']['sha256'])
        for expected_exit in (12,0):
            child=Child()
            with patch('loadout_env.subprocess.Popen',return_value=child) as spawn:
                run=e.launch('生存')['lastRun']
                data=e.profile('生存')/'runs'/run/'data'
                argv=spawn.call_args.args[0]
                self.assertNotIn(str(self.game),argv[0]);self.assertIn('-cachedir='+str(data),argv)
                self.assertTrue((data/'mods/pkg-0001/42/mod.info').is_file())
                self.assertIn('mod = Cars,',(data/'mods/default.txt').read_text(encoding='utf-8'))
                (data/'console.txt').write_text(VALID_ROSTER_LOG,encoding='utf-8')
                save=data/'Saves/Sandbox/world';save.mkdir(parents=True)
                (save/'map_ver.bin').write_bytes(b'old save')
                with self.assertRaises(ValueError):e.idle()
                child.code=expected_exit;e.idle()
                # Verify zero-residue unmount after game exit
                self.assertEqual(list((data/'mods').glob('pkg-*')),[])
                if expected_exit:
                    with self.assertRaises(ValueError):e.confirm('生存')
                else:good=e.confirm('生存')
        newer=e.commit('生存',self.draft);self.assertNotEqual(key,newer['active'])
        child=Child()
        with patch('loadout_env.subprocess.Popen',return_value=child):
            newer=e.launch('生存')
            data=e.profile('生存')/'runs'/newer['lastRun']/'data'
            (data/'Saves/Sandbox/world/map_ver.bin').write_bytes(b'changed')
            child.code=1;e.idle()
        back=e.rollback('生存');self.assertEqual(back['active'],key);self.assertEqual(back['lastRun'],good['goodRun'])
        self.assertEqual((e.profile('生存')/'runs'/back['lastRun']/'data/Saves/Sandbox/world/map_ver.bin').read_bytes(),b'old save')
        self.assertIsNone(e.state('另一个玩法')['goodRun'])

    def test_git_commit_rollback_without_prior_game_run(self):
        e=self.env
        c1=e.commit('流派A',dict(self.draft,order=['Core']))['active']
        c2=e.commit('流派A',self.draft)['active']
        self.assertNotEqual(c1,c2)
        rolled=e.rollback('流派A')
        self.assertEqual(rolled['active'],c1)

    def test_integrity_and_compatible_lock_import(self):
        e=self.env;s=e.commit('A',self.draft);lock=e.lock(s['active'])
        other=Environments(self.root/'other',lambda:(self.game,[]));other.game=e.game;other.roots=e.roots.copy()
        self.assertEqual(other.commit('B',lock,True)['active'],s['active'])
        # Simulate Workshop author updating Cars mod on disk
        (self.libs/'Cars/42/mod.info').write_text('id=Cars\nname=Cars Mod\nrequire=Core\nmodversion=2.1',encoding='utf-8')
        fresh=Environments(self.root/'fresh',lambda:(self.game,[]));fresh.game=e.game;fresh.roots=e.roots.copy()
        with self.assertRaises(ValueError):
            fresh.commit('Strict',lock,imported=True,allow_drift=False)
        synced=fresh.commit('Compat',lock,imported=True,allow_drift=True)
        self.assertIn('Cars',synced.get('lastDrift',[]))
        # Tampering canonical package cache is strictly caught
        (e.packages/lock['packages']['Core']['sha256']/'42/mod.info').write_text('id=changed',encoding='utf-8')
        with self.assertRaises(ValueError):e.commit('C',lock,True,allow_drift=False)
        with self.assertRaises(ValueError):e.launch('A')
        self.assertIsNone(e.state('C')['active'])

    def test_crash_log_pinpointing_and_fast_bisect(self):
        e=self.env
        ids=['Core']+[f'Mod{i}' for i in range(1,8)]
        draft={'version':'42.22','order':ids,'maps':[],'rules':[],'sources':{}}
        for mid in ids:
            root=self.libs/mid;(root/'42').mkdir(parents=True,exist_ok=True)
            req='\nrequire=Core' if mid!='Core' else ''
            (root/'42/mod.info').write_text(f'id={mid}\nname=Display {mid}{req}',encoding='utf-8')
            e.roots[mid]=(root,'999');draft['sources'][mid]=mid
        e.commit('排错',draft)
        # Simulate a crashed run with STACK TRACE pointing to Display Mod6 and pkg-0006
        child=Child()
        with patch('loadout_env.subprocess.Popen',return_value=child):
            run_id=e.launch('排错')['lastRun']
            data=e.profile('排错')/'runs'/run_id/'data'
            (data/'console.txt').write_text(
                '-----------------------------------------\n'
                'STACK TRACE\n'
                '-----------------------------------------\n'
                'function: update -- file: BadScript.lua line # 42 | MOD: Display Mod6\n'
                'ERROR: General , 1700000100> ExceptionLogger.logException> Exception thrown at /mods/pkg-0006/media/lua/client/BadScript.lua\n',
                encoding='utf-8'
            )
            child.code=1;e.idle()
        inspected=e.inspect('排错')
        self.assertEqual(inspected['suspects'][0],'Mod6')
        self.assertTrue(inspected['fatalCrash'])
        # Run Auto-Bisect: baseline passes -> suspect leave-out check passes -> pinpoints Mod6 in just 2 trials!
        with patch('environment_server.env',e),patch('environment_server.STORE',e.store):
            d=diagnosis('排错','diagnose')['diagnosis']
            self.assertEqual(d['next'],[])
            # Step 1: baseline passes
            c1=Child()
            with patch('loadout_env.subprocess.Popen',return_value=c1):diagnosis('排错','trial')
            c1.code=0;e.idle()
            d=diagnosis('排错','feedback',failed=False)['diagnosis']
            self.assertNotIn('Mod6',d['next'])
            # Step 2: running without Mod6 does NOT crash -> Mod6 isolated immediately!
            c2=Child()
            with patch('loadout_env.subprocess.Popen',return_value=c2):diagnosis('排错','trial')
            c2.code=0;e.idle()
            d=diagnosis('排错','feedback',failed=False)['diagnosis']
            self.assertEqual(d['culprits'],['Mod6'])
            self.assertIsNone(d['next'])
            self.assertIsNone(e.state('排错')['good'])

    def test_bisect_logarithmic_without_log_clue(self):
        e=self.env;e.commit('A',self.draft)
        with patch('environment_server.env',e),patch('environment_server.STORE',e.store):
            d=diagnosis('A','diagnose')['diagnosis'];self.assertEqual(d['next'],[])
            for failed in (False,True):
                child=Child()
                with patch('loadout_env.subprocess.Popen',return_value=child):diagnosis('A','trial')
                child.code=int(failed);e.idle()
                d=diagnosis('A','feedback',failed)['diagnosis']
            self.assertEqual(d['culprits'],['Core'])
            self.assertIsNone(e.state('A')['good'])

    def test_preflight_map_overlap_and_java_warnings(self):
        e=self.env
        for mid in ('MapA','MapB'):
            root=self.libs/mid;(root/'42/media/maps'/mid).mkdir(parents=True)
            (root/'42/mod.info').write_text(f'id={mid}\nname={mid}',encoding='utf-8')
            (root/'42/media/maps'/mid/'world_30_25.lotpack').write_bytes(b'chunk')
            if mid=='MapB':(root/'42/agent.jar').write_bytes(b'jar')
            e.roots[mid]=(root,'555')
        s=e.commit('地图测试',{'version':'42.22','order':['MapA','MapB'],'maps':[],'rules':[],'sources':{'MapA':'MapA','MapB':'MapB'}})
        lock=e.lock(s['active'])
        self.assertEqual(lock['maps'],['MapA','MapB','Muldraugh, KY'])
        rep=preflight_report(lock,e.packages)
        self.assertTrue(rep['ok'])
        self.assertTrue(any('world_*.lotpack' in w for w in rep['warnings']))
        self.assertTrue(any('Java 字节码' in w for w in rep['warnings']))

    def test_drift_rejects_strict(self):
        e=self.env;s=e.commit('A',self.draft);lock=e.lock(s['active'])
        lock['game']=dict(self.build,build='old')
        with self.assertRaises(ValueError):e.commit('A',lock,True,allow_drift=False)
        self.assertEqual(e.state('A')['active'],s['active'])

    def test_offline_seed_workshop_lookup_and_search(self):
        calls=[]
        def single_batch_spy(ids):
            calls.append(list(ids))
            return {}
        with patch('dependency_sources.fetch_published_details',side_effect=single_batch_spy),patch('dependency_sources.request',side_effect=OSError('offline')):
            batch=resolve_missing_batch([
                {'id':'tsarslib','parents':[]},
                {'id':'require=DylansTiles','parents':[]},
                {'id':'modoptions','parents':[]}
            ])
            # Verify ALL mods in the batch were merged into a SINGLE Steam API call!
            self.assertEqual(len(calls),1)
            self.assertEqual(batch[1]['cleanId'],'DylansTiles')
            self.assertTrue(all(len(x['candidates'])>=1 for x in batch))
            searched=search_workshop('ModOptions')
            self.assertTrue(any(m.lower()=='modoptions' for r in searched for m in r.get('modIds',[])))

    def test_mount_auto_repairs_dirty_mod_info_without_touching_workshop(self):
        e=self.env
        for mid,req in [('DylansTiles',''),('tkTiles_01',''),('Yacht','tkTiles_01,require=DylansTiles')]:
            root=self.libs/mid;(root/'42').mkdir(parents=True,exist_ok=True)
            body=f'id={mid}\nname={mid}'+(f'\nrequire={req}' if req else '')
            (root/'42/mod.info').write_text(body,encoding='utf-8')
            e.roots[mid]=(root,'777')
        s=e.commit('脏语法测试',{'version':'42.22','order':['tkTiles_01','DylansTiles','Yacht'],'maps':[],'rules':[],'sources':{'tkTiles_01':'tkTiles_01','DylansTiles':'DylansTiles','Yacht':'Yacht'}})
        child=Child()
        with patch('loadout_env.subprocess.Popen',return_value=child):
            run_id=e.launch('脏语法测试')['lastRun']
            mounted_info=(e.profile('脏语法测试')/'runs'/run_id/'data/mods/pkg-0002/42/mod.info').read_text(encoding='utf-8')
            # Mounted view seen by game engine has clean syntax:
            self.assertIn('require=tkTiles_01,DylansTiles',mounted_info)
            self.assertNotIn(',require=',mounted_info)
            # Original Workshop file on disk remains 100% untouched:
            raw_ws=(self.libs/'Yacht/42/mod.info').read_text(encoding='utf-8')
            self.assertIn('require=tkTiles_01,require=DylansTiles',raw_ws)
            child.code=0;e.idle()

    def test_clean_uninstall_and_residual_purge_preserves_saves_and_siblings(self):
        # Set up realistic Workshop library (108600) + Zomboid user home with default.txt, Lua configs, and Saves
        ws_lib=self.root/'108600'
        # Item 11111 has TWO sub-mods: SubA (to uninstall) and SubB (must survive!)
        sub_a=ws_lib/'11111/mods/SubA/42';sub_a.mkdir(parents=True)
        (sub_a/'mod.info').write_text('id=SubA\nname=SubA',encoding='utf-8')
        sub_b=ws_lib/'11111/mods/SubB/42';sub_b.mkdir(parents=True)
        (sub_b/'mod.info').write_text('id=SubB\nname=SubB',encoding='utf-8')
        # Item 22222 has ONE mod: SoloMod with map SoloTown (entire 22222 folder should be deleted!)
        solo=ws_lib/'22222/mods/SoloMod/42';(solo/'media/maps/SoloTown').mkdir(parents=True)
        (solo/'mod.info').write_text('id=SoloMod\nname=SoloMod',encoding='utf-8')

        zhome=self.root/'Zomboid'
        (zhome/'mods').mkdir(parents=True)
        (zhome/'mods/default.txt').write_text(
            'VERSION = 1,\nmods {\n    mod = \\SoloMod,\n    mod = SubB,\n}\nmaps {\n    map = SoloTown,\n    map = Muldraugh, KY,\n}\n',
            encoding='utf-8'
        )
        (zhome/'Lua').mkdir(parents=True)
        (zhome/'Lua/SoloMod.ini').write_text('cached=1',encoding='utf-8')
        (zhome/'Lua/KeepOther.ini').write_text('keep=1',encoding='utf-8')
        (zhome/'Saves/Survivor/MySave').mkdir(parents=True)
        (zhome/'Saves/Survivor/MySave/map_ver.bin').write_bytes(b'precious-save')

        env2=Environments(self.root/'env_uninst',lambda:(self.game,[ws_lib]))
        scanned=env2.scan()
        # Commit SoloMod once so packages/ and mount-cache/ caches exist
        solo_uri=next(i['path'] for i in scanned['infos'] if 'SoloMod' in i['path'])
        env2.commit('测试卸载',{'version':'42.22','order':['SoloMod'],'maps':['SoloTown'],'rules':[],'sources':{'SoloMod':solo_uri}})
        self.assertTrue(any(env2.packages.iterdir()))

        rep=env2.uninstall_mods(['SubA','SoloMod'],clean_residuals=True,unsubscribe=False,zomboid_home=zhome)
        self.assertIn('SoloMod',rep['removedIds'])
        self.assertIn('SubA',rep['removedIds'])
        # Item 22222 completely gone; Item 11111/mods/SubA gone, but sibling SubB still intact!
        self.assertFalse((ws_lib/'22222').exists())
        self.assertFalse((ws_lib/'11111/mods/SubA').exists())
        self.assertTrue((ws_lib/'11111/mods/SubB/42/mod.info').is_file())
        # Residuals cleaned: packages cache purged, SoloMod.ini removed, default.txt scrubbed
        self.assertEqual(list(env2.packages.iterdir()),[])
        self.assertFalse((zhome/'Lua/SoloMod.ini').exists())
        self.assertTrue((zhome/'Lua/KeepOther.ini').is_file())
        cleaned_default=(zhome/'mods/default.txt').read_text(encoding='utf-8')
        self.assertNotIn('SoloMod',cleaned_default)
        self.assertNotIn('SoloTown',cleaned_default)
        self.assertIn('SubB',cleaned_default)
        self.assertIn('Muldraugh, KY',cleaned_default)
        # Saves MUST remain 100% untouched!
        self.assertEqual((zhome/'Saves/Survivor/MySave/map_ver.bin').read_bytes(),b'precious-save')

    def test_end_to_end_request_http_and_db_telemetry_waterfall(self):
        import io
        from urllib.error import HTTPError
        import dependency_sources

        # Reset details cache for deterministic HTTP span capture
        with dependency_sources._CACHE_LOCK:
            dependency_sources._DETAILS_CACHE.clear()
        dependency_sources._RATE_LIMITED_UNTIL = 0.0

        def fake_429(req, timeout=8):
            raise HTTPError(req.full_url, 429, 'Too Many Requests', {}, io.BytesIO(b'rate limited'))

        with patch('dependency_sources.urlopen', side_effect=fake_429):
            with trace_span(
                'api.request',
                'POST /environment [resolve_missing]',
                target='/environment',
                trace_id='tr-test-waterfall-001',
                reason='测试全链路 API + 索引 + HTTP 429 降级 + 数据库落盘追踪'
            ):
                # 1. Perform DB/lock commit & read inside the same trace
                st = self.env.commit('诊断流派', self.draft)
                _ = self.env.lock(st['active'])
                # 2. Perform Workshop batch resolution that triggers outbound HTTP 429 & degrades to 67k seed!
                resolved = resolve_missing_batch([{'id': 'tsarslib', 'parents': []}])
                self.assertTrue(len(resolved[0]['candidates']) >= 1)

        diag = get_telemetry_store().query_diagnostics(limit_traces=10)
        self.assertGreaterEqual(diag['dbQueryMs'], 0.0)
        tr = next(t for t in diag['traces'] if t['traceId'] == 'tr-test-waterfall-001')
        # Outer request succeeded via offline seed fallback, but inner HTTP 429 flagged trace as 'warn'!
        self.assertEqual(tr['status'], 'warn')
        self.assertGreaterEqual(tr['httpCount'], 1)
        self.assertGreaterEqual(tr['dbCount'], 2)
        self.assertTrue(tr['slowestSpan'])

        categories = {s['category'] for s in tr['spans']}
        self.assertIn('api.request', categories)
        self.assertIn('fs.package', categories)
        self.assertIn('db.write', categories)
        self.assertIn('db.read', categories)
        self.assertIn('index.query', categories)
        self.assertIn('http.outbound', categories)

        # Verify HTTP 429 error span recorded exact status code, reason & 120s circuit breaker attribute
        http_err = next(e for e in diag['recentErrors'] if e['traceId'] == 'tr-test-waterfall-001' and e['category'] == 'http.outbound')
        self.assertEqual(http_err['errorType'], 'HTTPError')
        self.assertEqual(http_err['attrs'].get('http_status'), 429)
        self.assertEqual(http_err['attrs'].get('circuit_breaker_tripped_s'), 120)
        self.assertTrue((self.root / 'diag' / 'telemetry.sqlite3').is_file())
        self.assertTrue((self.root / 'diag' / 'traces.jsonl').is_file())
        dependency_sources._RATE_LIMITED_UNTIL = 0.0

if __name__=='__main__':unittest.main()
