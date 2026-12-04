"""End-to-end structured tracing for API requests, outbound HTTP, DB/storage I/O, and subprocesses."""
from contextlib import contextmanager
import contextvars
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import re
import shutil
import sqlite3
import threading
import time
import traceback
import uuid

_CURRENT_TRACE = contextvars.ContextVar('pz_current_trace', default=None)
_CURRENT_SPAN = contextvars.ContextVar('pz_current_span', default=None)

MAX_TRACES = 1500
MAX_SPANS = 15000
MAX_JSONL_BYTES = 5 * 1024 * 1024


def _now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


def _new_id(prefix):
    return f'{prefix}-{int(time.time() * 1000):x}-{uuid.uuid4().hex[:8]}'


def _redact_url(url):
    if not url:
        return ''
    s = str(url)
    s = re.sub(r'([?&](?:key|token|access_token|password)=)[^&]+', r'\1***', s, flags=re.I)
    s = re.sub(r'(#env=)[^\s&]+', r'\1***', s, flags=re.I)
    return s


def _safe_attrs(attrs):
    if not attrs:
        return {}
    clean = {}
    for k, v in attrs.items():
        if k.lower() in ('token', 'x-planner-token', 'authorization', 'password', 'secret'):
            continue
        if isinstance(v, (str, int, float, bool)) or v is None:
            clean[k] = _redact_url(v) if isinstance(v, str) and ('http://' in v or 'https://' in v) else v
        elif isinstance(v, Path):
            clean[k] = str(v)
        else:
            try:
                s = json.dumps(v, ensure_ascii=False, default=str)
                clean[k] = json.loads(s) if len(s) <= 4000 else s[:4000] + '...(truncated)'
            except Exception:
                clean[k] = str(v)[:1000]
    return clean


class TelemetryStore:
    """Thread-safe SQLite + rotating JSONL store for full request/HTTP/DB trace waterfalls."""

    def __init__(self, diag_dir):
        self.diag_dir = Path(diag_dir)
        self.db_path = self.diag_dir / 'telemetry.sqlite3'
        self.jsonl_path = self.diag_dir / 'traces.jsonl'
        self._lock = threading.Lock()
        self._conn = None
        self._write_counter = 0

    def _ensure_db(self):
        if self._conn is not None:
            return self._conn
        self.diag_dir.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA journal_mode=WAL;')
        conn.execute('PRAGMA synchronous=NORMAL;')
        conn.executescript('''
            CREATE TABLE IF NOT EXISTS traces (
                trace_id TEXT PRIMARY KEY,
                root_name TEXT NOT NULL,
                category TEXT NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT NOT NULL,
                duration_ms REAL NOT NULL,
                status TEXT NOT NULL,
                error_type TEXT DEFAULT '',
                error_message TEXT DEFAULT '',
                span_count INTEGER DEFAULT 1,
                http_count INTEGER DEFAULT 0,
                db_count INTEGER DEFAULT 0,
                slowest_span TEXT DEFAULT '',
                slowest_ms REAL DEFAULT 0,
                summary_json TEXT DEFAULT '{}'
            );
            CREATE INDEX IF NOT EXISTS idx_traces_started ON traces(started_at DESC);
            CREATE INDEX IF NOT EXISTS idx_traces_status ON traces(status);

            CREATE TABLE IF NOT EXISTS spans (
                span_id TEXT PRIMARY KEY,
                trace_id TEXT NOT NULL,
                parent_span_id TEXT DEFAULT '',
                seq INTEGER NOT NULL,
                category TEXT NOT NULL,
                name TEXT NOT NULL,
                target TEXT DEFAULT '',
                started_at TEXT NOT NULL,
                duration_ms REAL NOT NULL,
                status TEXT NOT NULL,
                reason TEXT DEFAULT '',
                error_type TEXT DEFAULT '',
                error_message TEXT DEFAULT '',
                attrs_json TEXT DEFAULT '{}'
            );
            CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id, seq ASC);
            CREATE INDEX IF NOT EXISTS idx_spans_category ON spans(category, duration_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_spans_status ON spans(status);
        ''')
        conn.commit()
        self._conn = conn
        return conn

    def persist_trace(self, trace_record, span_records):
        """Persist a completed trace and all its child spans atomically, recording SQLite write cost."""
        t0 = time.perf_counter_ns()
        try:
            with self._lock:
                conn = self._ensure_db()
                with conn:
                    conn.execute(
                        '''INSERT OR REPLACE INTO traces (
                            trace_id, root_name, category, started_at, ended_at, duration_ms,
                            status, error_type, error_message, span_count, http_count, db_count,
                            slowest_span, slowest_ms, summary_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                        (
                            trace_record['trace_id'],
                            trace_record['root_name'],
                            trace_record['category'],
                            trace_record['started_at'],
                            trace_record['ended_at'],
                            trace_record['duration_ms'],
                            trace_record['status'],
                            trace_record['error_type'],
                            trace_record['error_message'],
                            trace_record['span_count'],
                            trace_record['http_count'],
                            trace_record['db_count'],
                            trace_record['slowest_span'],
                            trace_record['slowest_ms'],
                            json.dumps(trace_record.get('attrs', {}), ensure_ascii=False)
                        )
                    )
                    conn.executemany(
                        '''INSERT OR REPLACE INTO spans (
                            span_id, trace_id, parent_span_id, seq, category, name, target,
                            started_at, duration_ms, status, reason, error_type, error_message, attrs_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                        [
                            (
                                s['span_id'],
                                s['trace_id'],
                                s['parent_span_id'],
                                s['seq'],
                                s['category'],
                                s['name'],
                                s['target'],
                                s['started_at'],
                                s['duration_ms'],
                                s['status'],
                                s['reason'],
                                s['error_type'],
                                s['error_message'],
                                json.dumps(s.get('attrs', {}), ensure_ascii=False)
                            )
                            for s in span_records
                        ]
                    )
                    self._write_counter += 1
                    if self._write_counter % 50 == 0:
                        self._prune_locked(conn)

                sqlite_ms = round((time.perf_counter_ns() - t0) / 1_000_000, 3)
                line_obj = {
                    **trace_record,
                    'sqlitePersistMs': sqlite_ms,
                    'spans': span_records
                }
                self._append_jsonl_locked(line_obj)
        except Exception:
            # Never allow telemetry I/O errors to break user gameplay or API handlers
            pass

    def _prune_locked(self, conn):
        conn.execute(
            '''DELETE FROM traces WHERE trace_id NOT IN (
                SELECT trace_id FROM traces ORDER BY started_at DESC LIMIT ?
            )''',
            (MAX_TRACES,)
        )
        conn.execute(
            '''DELETE FROM spans WHERE trace_id NOT IN (SELECT trace_id FROM traces)'''
        )
        conn.execute(
            '''DELETE FROM spans WHERE span_id NOT IN (
                SELECT span_id FROM spans ORDER BY started_at DESC LIMIT ?
            )''',
            (MAX_SPANS,)
        )

    def _append_jsonl_locked(self, obj):
        self.diag_dir.mkdir(parents=True, exist_ok=True)
        if self.jsonl_path.is_file() and self.jsonl_path.stat().st_size >= MAX_JSONL_BYTES:
            bak = self.diag_dir / 'traces.jsonl.1'
            try:
                if bak.exists():
                    bak.unlink()
                self.jsonl_path.replace(bak)
            except OSError:
                pass
        raw = (json.dumps(obj, ensure_ascii=False) + '\n').encode('utf-8')
        with self.jsonl_path.open('ab') as f:
            f.write(raw)

    def query_diagnostics(self, limit_traces=40, status_filter=None, category_filter=None):
        """Query recent traces, their full span waterfalls, and aggregated HTTP/DB/FS metrics."""
        q_start = time.perf_counter_ns()
        with self._lock:
            conn = self._ensure_db()
            clauses = []
            params = []
            if status_filter in ('ok', 'error'):
                clauses.append('status = ?')
                params.append(status_filter)
            if category_filter:
                clauses.append('category = ?')
                params.append(category_filter)
            where_sql = ('WHERE ' + ' AND '.join(clauses)) if clauses else ''
            params.append(max(1, min(int(limit_traces), 200)))

            trace_rows = conn.execute(
                f'SELECT * FROM traces {where_sql} ORDER BY started_at DESC LIMIT ?',
                params
            ).fetchall()

            trace_ids = [r['trace_id'] for r in trace_rows]
            spans_by_trace = {tid: [] for tid in trace_ids}
            if trace_ids:
                placeholders = ','.join('?' for _ in trace_ids)
                span_rows = conn.execute(
                    f'SELECT * FROM spans WHERE trace_id IN ({placeholders}) ORDER BY seq ASC',
                    trace_ids
                ).fetchall()
                for sr in span_rows:
                    spans_by_trace[sr['trace_id']].append({
                        'spanId': sr['span_id'],
                        'parentSpanId': sr['parent_span_id'],
                        'seq': sr['seq'],
                        'category': sr['category'],
                        'name': sr['name'],
                        'target': sr['target'],
                        'startedAt': sr['started_at'],
                        'durationMs': sr['duration_ms'],
                        'status': sr['status'],
                        'reason': sr['reason'],
                        'errorType': sr['error_type'],
                        'errorMessage': sr['error_message'],
                        'attrs': json.loads(sr['attrs_json'] or '{}')
                    })

            # Aggregate summary by span category (API, HTTP, DB/Index, Filesystem, Process)
            cat_stats = [
                dict(r) for r in conn.execute('''
                    SELECT
                        category,
                        COUNT(*) AS count,
                        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errorCount,
                        ROUND(AVG(duration_ms), 2) AS avgMs,
                        ROUND(MAX(duration_ms), 2) AS maxMs,
                        ROUND(SUM(duration_ms), 2) AS totalMs
                    FROM spans
                    GROUP BY category
                    ORDER BY totalMs DESC
                ''').fetchall()
            ]

            recent_errors = [
                {
                    'traceId': r['trace_id'],
                    'spanId': r['span_id'],
                    'category': r['category'],
                    'name': r['name'],
                    'target': r['target'],
                    'startedAt': r['started_at'],
                    'durationMs': r['duration_ms'],
                    'reason': r['reason'],
                    'errorType': r['error_type'],
                    'errorMessage': r['error_message'],
                    'attrs': json.loads(r['attrs_json'] or '{}')
                }
                for r in conn.execute('''
                    SELECT * FROM spans
                    WHERE status = 'error'
                    ORDER BY started_at DESC
                    LIMIT 25
                ''').fetchall()
            ]

            slowest_spans = [
                {
                    'traceId': r['trace_id'],
                    'category': r['category'],
                    'name': r['name'],
                    'target': r['target'],
                    'startedAt': r['started_at'],
                    'durationMs': r['duration_ms'],
                    'status': r['status'],
                    'reason': r['reason'],
                    'attrs': json.loads(r['attrs_json'] or '{}')
                }
                for r in conn.execute('''
                    SELECT * FROM spans
                    ORDER BY duration_ms DESC
                    LIMIT 20
                ''').fetchall()
            ]

        query_ms = round((time.perf_counter_ns() - q_start) / 1_000_000, 3)
        traces_out = []
        for tr in trace_rows:
            traces_out.append({
                'traceId': tr['trace_id'],
                'rootName': tr['root_name'],
                'category': tr['category'],
                'startedAt': tr['started_at'],
                'endedAt': tr['ended_at'],
                'durationMs': tr['duration_ms'],
                'status': tr['status'],
                'errorType': tr['error_type'],
                'errorMessage': tr['error_message'],
                'spanCount': tr['span_count'],
                'httpCount': tr['http_count'],
                'dbCount': tr['db_count'],
                'slowestSpan': tr['slowest_span'],
                'slowestMs': tr['slowest_ms'],
                'attrs': json.loads(tr['summary_json'] or '{}'),
                'spans': spans_by_trace.get(tr['trace_id'], [])
            })

        return {
            'dbQueryMs': query_ms,
            'dbPath': str(self.db_path),
            'categorySummary': cat_stats,
            'recentErrors': recent_errors,
            'slowestOperations': slowest_spans,
            'traces': traces_out
        }

    def close(self):
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
                self._conn = None


class _ActiveTrace:
    def __init__(self, trace_id, root_name, category, attrs):
        self.trace_id = trace_id
        self.root_name = root_name
        self.category = category
        self.started_at = _now_iso()
        self.start_ns = time.perf_counter_ns()
        self.attrs = _safe_attrs(attrs)
        self.spans = []
        self._seq = 0
        self._lock = threading.Lock()

    def next_seq(self):
        with self._lock:
            self._seq += 1
            return self._seq

    def add_span(self, span_dict):
        with self._lock:
            self.spans.append(span_dict)


class SpanHandle:
    """Mutable handle yielded inside `with trace_span(...) as sp:` to attach rich diagnostics."""

    def __init__(self, span_id, trace_obj, parent_span_id, seq, category, name, target='', reason='', attrs=None):
        self.span_id = span_id
        self.trace_obj = trace_obj
        self.parent_span_id = parent_span_id or ''
        self.seq = seq
        self.category = category
        self.name = name
        self.target = _redact_url(target) if target else ''
        self.reason = reason or ''
        self.started_at = _now_iso()
        self.start_ns = time.perf_counter_ns()
        self.attrs = _safe_attrs(attrs)
        self.status = 'ok'
        self.error_type = ''
        self.error_message = ''

    def set_attr(self, key, value):
        cleaned = _safe_attrs({key: value})
        self.attrs.update(cleaned)

    def update_attrs(self, mapping):
        self.attrs.update(_safe_attrs(mapping))

    def set_reason(self, reason_text):
        self.reason = str(reason_text or '')[:500]

    def set_target(self, target_text):
        self.target = _redact_url(target_text)[:500]

    def mark_error(self, err_type, err_msg):
        self.status = 'error'
        self.error_type = str(err_type or 'Error')[:120]
        self.error_message = str(err_msg or '')[:1000]


# Global singleton store (configured to `environments/diagnostics` by default)
_DEFAULT_DIAG_DIR = Path(__file__).resolve().parents[2] / 'environments' / 'diagnostics'
_STORE = TelemetryStore(_DEFAULT_DIAG_DIR)


def configure_telemetry_dir(diag_dir):
    global _STORE
    diag_path = Path(diag_dir)
    if _STORE.diag_dir != diag_path:
        _STORE.close()
        _STORE = TelemetryStore(diag_path)
    return _STORE


def get_telemetry_store():
    return _STORE


def current_trace_id():
    tr = _CURRENT_TRACE.get()
    return tr.trace_id if tr else ''


@contextmanager
def trace_span(category, name, target='', reason='', trace_id=None, attrs=None):
    """
    Context manager that records an operation span with microsecond precision.
    - If no active trace exists in `contextvars`, automatically creates a root trace and persists
      the entire span waterfall to SQLite + JSONL upon exit.
    - If already inside a trace, attaches as a child span under the current parent span!
    """
    existing_trace = _CURRENT_TRACE.get()
    is_root = existing_trace is None
    if is_root:
        tid = (
            str(trace_id).strip()
            if trace_id and re.fullmatch(r'[A-Za-z0-9_.\-]{4,80}', str(trace_id).strip())
            else _new_id('tr')
        )
        tr_obj = _ActiveTrace(tid, name, category, attrs)
        tok_trace = _CURRENT_TRACE.set(tr_obj)
        parent_id = ''
    else:
        tr_obj = existing_trace
        tok_trace = None
        parent_span = _CURRENT_SPAN.get()
        parent_id = parent_span.span_id if parent_span else ''

    sp = SpanHandle(
        span_id=_new_id('sp'),
        trace_obj=tr_obj,
        parent_span_id=parent_id,
        seq=tr_obj.next_seq(),
        category=category,
        name=name,
        target=target,
        reason=reason,
        attrs=attrs
    )
    tok_span = _CURRENT_SPAN.set(sp)
    try:
        yield sp
    except BaseException as exc:
        sp.status = 'error'
        sp.error_type = type(exc).__name__
        sp.error_message = str(exc)[:1000]
        tb_lines = traceback.format_exception(type(exc), exc, exc.__traceback__)
        sp.set_attr('stack_tail', ''.join(tb_lines[-4:])[:1500])
        raise
    finally:
        duration_ms = round((time.perf_counter_ns() - sp.start_ns) / 1_000_000, 3)
        span_record = {
            'span_id': sp.span_id,
            'trace_id': tr_obj.trace_id,
            'parent_span_id': sp.parent_span_id,
            'seq': sp.seq,
            'category': sp.category,
            'name': sp.name,
            'target': sp.target,
            'started_at': sp.started_at,
            'duration_ms': duration_ms,
            'status': sp.status,
            'reason': sp.reason,
            'error_type': sp.error_type,
            'error_message': sp.error_message,
            'attrs': sp.attrs
        }
        tr_obj.add_span(span_record)
        _CURRENT_SPAN.reset(tok_span)

        if is_root:
            _CURRENT_TRACE.reset(tok_trace)
            ordered_spans = sorted(tr_obj.spans, key=lambda x: x['seq'])
            non_root = [s for s in ordered_spans if s['span_id'] != sp.span_id] or ordered_spans
            slowest = max(non_root, key=lambda x: x['duration_ms']) if non_root else span_record
            http_cnt = sum(1 for s in ordered_spans if s['category'].startswith('http'))
            db_cnt = sum(1 for s in ordered_spans if s['category'].startswith(('db', 'index')))
            any_err = next((s for s in ordered_spans if s['status'] == 'error'), None)
            trace_status = 'error' if sp.status == 'error' else ('warn' if any_err else 'ok')
            trace_record = {
                'trace_id': tr_obj.trace_id,
                'root_name': tr_obj.root_name,
                'category': tr_obj.category,
                'started_at': tr_obj.started_at,
                'ended_at': _now_iso(),
                'duration_ms': duration_ms,
                'status': trace_status,
                'error_type': sp.error_type or (any_err['error_type'] if any_err else ''),
                'error_message': sp.error_message or (any_err['error_message'] if any_err else ''),
                'span_count': len(ordered_spans),
                'http_count': http_cnt,
                'db_count': db_cnt,
                'slowest_span': f"{slowest['category']}:{slowest['name']}",
                'slowest_ms': slowest['duration_ms'],
                'attrs': {**tr_obj.attrs, **sp.attrs}
            }
            _STORE.persist_trace(trace_record, ordered_spans)


def collect_environment_snapshot(project_root, store_dir, game_build=None):
    """Collect anonymized OS, Python, disk free space, and proxy status for bug diagnosis."""
    drives = {}
    for drv in ('C:/', 'D:/', 'E:/', 'F:/', 'G:/', 'H:/'):
        if os.path.exists(drv):
            try:
                u = shutil.disk_usage(drv)
                drives[drv] = {
                    'totalGiB': round(u.total / (1024 ** 3), 2),
                    'freeGiB': round(u.free / (1024 ** 3), 2)
                }
            except OSError:
                pass

    proxy_flags = {
        k: bool(os.environ.get(k))
        for k in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy')
        if os.environ.get(k)
    }

    return {
        'capturedAt': _now_iso(),
        'os': platform.platform(),
        'python': platform.python_version(),
        'machine': platform.machine(),
        'projectDrive': Path(project_root).drive,
        'storeDrive': Path(store_dir).drive,
        'drives': drives,
        'proxyConfigured': proxy_flags,
        'gameBuild': game_build or {}
    }
