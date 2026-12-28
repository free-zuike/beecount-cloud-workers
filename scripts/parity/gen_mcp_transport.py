#!/usr/bin/env python
"""生成上游 MCP Streamable HTTP 传输层 golden（官方 Python MCP SDK：stateless + json_response）。

用真实 uvicorn 启动上游应用（lifespan 会启动 MCP session manager），用真实 PAT 对
/api/v1/mcp 发送传输层矩阵：HTTP 方法 / Accept / Content-Type / JSON 解析错误 /
JSONRPCMessage Pydantic 校验文案 / 协议版本头 / 分发与错误形态 / GET SSE 流。

请求头里的 PAT / JWT 是随机的，golden 里用 {PAT} / {JWT} 占位，本地测试替换为自己的。

用法（在已 checkout 的上游仓库目录下运行，PYTHONPATH 指向上游仓库）：
    python <本文件> <fixtures目录>
"""
from __future__ import annotations
import os
import sys
import logging
logging.disable(logging.CRITICAL)

OUT_DIR = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(os.getcwd(), 'tests', 'fixtures')
os.makedirs(OUT_DIR, exist_ok=True)
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret')
sys.path.insert(0, os.getcwd())
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import base64, http.client, json, re, warnings
from _upstream_server import UpstreamServer

warnings.filterwarnings('ignore')

VOLATILE_HEADERS = {'date', 'server', 'x-response-time-ms', 'x-request-id', 'transfer-encoding'}
HDRS = ('content-type', 'allow', 'cache-control', 'connection', 'mcp-session-id', 'www-authenticate', 'content-length', 'vary',
        'access-control-allow-origin', 'access-control-allow-credentials')
JSON = 'application/json'
SSE = 'text/event-stream'
BOTH = 'application/json, text/event-stream'

cases = []
port = None


def record(name, method, path, headers, body=None, stream=False):
    """headers 里的值不做占位替换，直接原样发送（调用方传真实 token）。"""
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30 if not stream else 5)
    try:
        conn.request(method, path, body=body.encode('utf-8') if isinstance(body, str) else body, headers=headers)
        r = conn.getresponse()
        rh = {}
        for k, v in r.getheaders():
            k = k.lower()
            if k in VOLATILE_HEADERS or k == 'connection':
                continue
            if k == 'allow':
                v = ', '.join(sorted(x.strip() for x in v.split(',')))
            rh.setdefault(k, []).append(v)
        # 200 + text/event-stream 是常驻 SSE 流：不读 body（读了会阻塞到超时），只记录响应头
        if stream and r.status == 200 and 'text/event-stream' in (rh.get('content-type') or [''])[0]:
            text = None
        else:
            text = r.read().decode('utf-8', 'replace')
        status, hdrs = r.status, rh
    except Exception as exc:  # noqa: BLE001
        text, status, hdrs = f'GENERATOR ERROR {type(exc).__name__}: {exc}', 0, {}
    finally:
        conn.close()
    item = {'name': name, 'method': method, 'path': path, 'req': headers, 'status': status, 'headers': hdrs,
            'resp': text, 'stream': stream}
    if isinstance(body, bytes):
        item['body_b64'] = base64.b64encode(body).decode('ascii')
    else:
        item['body'] = body
    cases.append(item)


def call(name, method, headers, body=None, path='/api/v1/mcp'):
    record(name, method, path, headers, body, stream=False)


def stream_call(name, headers, path='/api/v1/mcp'):
    record(name, 'GET', path, headers, None, stream=True)


def seed_db(email: str) -> None:
    """给 PAT 用户灌一份与上游 upstream_dump.py seed_scenario 等价的账本夹具（真实 ORM 写入）。"""
    from datetime import datetime, timezone
    from src.database import SessionLocal
    from src.models import (
        Ledger, LedgerMember, MCPStateRecord, ReadTxProjection, User, UserAccountProjection,
        UserCategoryProjection, UserTagProjection,
    )
    now = datetime(2026, 5, 1, tzinfo=timezone.utc)
    with SessionLocal() as db:
        user = db.query(User).filter(User.email == email).one()
        uid = user.id
        db.add(Ledger(id='L1-i', external_id='L1', user_id=uid, name='主账本', currency='CNY', month_start_day=1, created_at=now))
        db.add(LedgerMember(ledger_id='L1-i', user_id=uid, role='owner'))
        db.add(UserCategoryProjection(sync_id='c1', user_id=uid, name='餐饮', kind='expense', sort_order=1, icon='🍜'))
        db.add(UserCategoryProjection(sync_id='c2', user_id=uid, name='工资', kind='income', sort_order=2))
        db.add(UserAccountProjection(sync_id='a1', user_id=uid, name='现金', account_type='cash', currency='CNY', initial_balance=100.0, credit_limit=500.0, hidden=False))
        db.add(UserAccountProjection(sync_id='a2', user_id=uid, name='招行', account_type='bank', currency='CNY', hidden=False))
        db.add(UserTagProjection(sync_id='g1', user_id=uid, name='出差', color='#00bcf2'))
        db.add(UserTagProjection(sync_id='g2', user_id=uid, name='客户', color='#ff9800'))
        txs = [
            ('t1', 'expense', 38.0, '2026-05-02', 'c1', 'a1', '星巴克', None, 'CNY', None),
            ('t2', 'expense', 12.5, '2026-05-02', 'c1', 'a1', '同秒第二笔', None, 'CNY', None),
            ('t3', 'income', 8000.0, '2026-05-10', 'c2', 'a2', None, None, 'CNY', None),
            ('t4', 'expense', 100.0, '2026-05-11', 'c1', 'a1', None, None, 'CNY', None),
            ('t5', 'expense', 20.0, '2026-05-12', 'c1', 'a1', None, None, 'CNY', None),
            ('t6', 'expense', 7.5, '2026-05-13', None, 'a1', None, None, 'USD', 1.03),
            ('t7', 'expense', 30.0, '2026-05-14', 'c1', 'a1', None, '出差,客户', 'CNY', None),
        ]
        for idx, (sync, kind, amount, day, cat, acc, note, tags, cur, native) in enumerate(txs):
            hour = 3 if day == '2026-05-02' else 2
            db.add(ReadTxProjection(
                sync_id=sync, ledger_id='L1-i', user_id=uid, tx_type=kind, amount=amount,
                happened_at=datetime.fromisoformat(f'{day}T{hour:02d}:30:00+00:00'),
                note=note, category_sync_id=cat,
                category_name={'c1': '餐饮', 'c2': '工资'}.get(cat or ''),
                category_kind={'c1': 'expense', 'c2': 'income'}.get(cat or ''),
                account_sync_id=acc,
                account_name={'a1': '现金', 'a2': '招行'}.get(acc or ''),
                tags_csv=tags, currency_code=cur, native_amount=native,
                attachments_json=('[{"fileName":"receipt.jpg","originalName":"receipt.jpg"}]' if sync == 't1' else None),
                tx_index=idx, created_by_user_id=uid, source_change_id=1,
                exclude_from_stats=(sync == 't4'), exclude_from_budget=(sync == 't5'),
            ))
        db.add(MCPStateRecord(
            id='cp1', user_id=uid, ledger_id='L1-i', kind='checkpoint', revision=1, status='confirmed',
            data_json={
                'account': {
                    'account_id': 'a1', 'owner_user_id': uid, 'name': '现金',
                    'account_type': 'cash', 'currency': 'CNY', 'initial_balance': 100.0,
                    'income': 0.0, 'expense': 0.0, 'transfer_in': 0.0, 'transfer_out': 0.0,
                    'balance': 100.0, 'hidden': False, 'exclude_from_total': False,
                },
                'actual_balance': 1000.0, 'calculated_balance': 100.0, 'difference': 900.0,
                'reconciled': False, 'at': '2026-05-02T23:59:59Z',
                'cutoff_exclusive': '2026-05-03T00:00:00+00:00', 'time_zone': 'UTC',
                'coverage': {
                    'ledger_ids': ['L1'], 'revision': 0,
                    'opening_balance_effective_date': 'legacy opening balance has no effective date',
                },
                'unassigned_candidates': [],
                'source_system': 'bank', 'coverage_from': '2026-05-01',
                'confirmed_by_user_id': uid,
            },
            created_at=now, updated_at=now,
        ))
        db.commit()
        return uid


with UpstreamServer() as srv:
    port = srv.port
    api = http.client.HTTPConnection('127.0.0.1', port, timeout=30)

    def api_call(method, path, body=None, headers=None):
        h = {'Accept': 'application/json', 'Content-Type': 'application/json'}
        if headers:
            h.update(headers)
        api.request(method, path, body=json.dumps(body).encode() if body is not None else None, headers=h)
        r = api.getresponse()
        return r.status, r.read().decode('utf-8', 'replace')

    email = 'mcp-transport@example.com'
    api_call('POST', '/api/v1/auth/register', {'email': email, 'password': 'password123', 'client_type': 'web', 'device_name': 'CI'})
    st, txt = api_call('POST', '/api/v1/auth/login', {'email': email, 'password': 'password123', 'client_type': 'web'})
    jwt = json.loads(txt)['access_token']
    st, txt = api_call('POST', '/api/v1/profile/pats', {'name': 'ci', 'scopes': ['mcp:read', 'mcp:write'], 'expires_in_days': None},
                       {'Authorization': f'Bearer {jwt}'})
    pat = json.loads(txt)['token']
    pat_id = json.loads(txt)['id']
    st, txt = api_call('POST', '/api/v1/profile/pats', {'name': 'ci-read', 'scopes': ['mcp:read'], 'expires_in_days': None},
                       {'Authorization': f'Bearer {jwt}'})
    pat_read = json.loads(txt)['token']
    st, txt = api_call('POST', '/api/v1/profile/pats', {'name': 'ci-write', 'scopes': ['mcp:write'], 'expires_in_days': None},
                       {'Authorization': f'Bearer {jwt}'})
    pat_write = json.loads(txt)['token']
    api.close()

    H = {'Authorization': f'Bearer {pat}', 'Accept': BOTH, 'Content-Type': JSON}

    # ---------------- 鉴权 ----------------
    call('auth-none', 'POST', {'Accept': BOTH, 'Content-Type': JSON}, '{}')
    stream_call('auth-none-get', {'Accept': SSE})
    call('auth-empty-header', 'POST', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': ''}, '{}')
    call('auth-bearer-empty', 'POST', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': 'Bearer '}, '{}')
    call('auth-bearer-spaces', 'POST', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': 'Bearer   '}, '{}')
    call('auth-token-scheme', 'POST', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': 'Token abc'}, '{}')
    call('auth-lowercase-scheme', 'POST', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': f'bearer {pat}'}, '{}')
    call('auth-jwt', 'POST', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': f'Bearer {jwt}'}, '{}')
    stream_call('auth-jwt-get', {'Accept': SSE, 'Authorization': f'Bearer {jwt}'})
    call('auth-bogus-pat', 'POST', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': 'Bearer bcmcp_bogusbogusbogusbogusbogus12'}, '{}')
    call('auth-pat-ws', 'POST', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': f'Bearer  {pat}  '}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('auth-put', 'PUT', {'Accept': BOTH, 'Content-Type': JSON, 'Authorization': f'Bearer {jwt}'}, '{}')
    call('auth-delete', 'DELETE', {'Authorization': f'Bearer {jwt}'})
    stream_call('auth-none-get-both', {'Accept': BOTH})

    # ---------------- HTTP 方法 / Accept / Content-Type ----------------
    stream_call('get-no-accept', {'Authorization': f'Bearer {pat}'})
    stream_call('get-json-accept', {'Authorization': f'Bearer {pat}', 'Accept': JSON})
    stream_call('get-sse', {'Authorization': f'Bearer {pat}', 'Accept': SSE})
    stream_call('get-both', {'Authorization': f'Bearer {pat}', 'Accept': BOTH})
    stream_call('get-sse-params', {'Authorization': f'Bearer {pat}', 'Accept': 'text/event-stream; charset=utf-8'})
    stream_call('get-star', {'Authorization': f'Bearer {pat}', 'Accept': '*/*'})
    stream_call('get-sse-upper', {'Authorization': f'Bearer {pat}', 'Accept': 'TEXT/EVENT-STREAM'})
    stream_call('get-sse-prefix', {'Authorization': f'Bearer {pat}', 'Accept': 'text/event-streamx'})
    stream_call('get-trailing-slash', {'Authorization': f'Bearer {pat}', 'Accept': SSE}, path='/api/v1/mcp/')
    call('head', 'HEAD', H, None)
    call('put', 'PUT', H, '{}')
    call('patch', 'PATCH', H, '{}')
    call('options', 'OPTIONS', {'Authorization': f'Bearer {pat}'}, None)
    call('trace', 'TRACE', H, '{}')
    call('delete', 'DELETE', H, None)
    call('delete-bad-accept', 'DELETE', {'Authorization': f'Bearer {pat}', 'Accept': SSE}, None)
    call('delete-sess-header', 'DELETE', {**H, 'Mcp-Session-Id': 'bogus'}, None)
    call('post-sse-only', 'POST', {**H, 'Accept': SSE}, '{}')
    call('post-star', 'POST', {**H, 'Accept': '*/*'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-both-reversed', 'POST', {**H, 'Accept': 'text/event-stream, application/json'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-json-params', 'POST', {**H, 'Accept': 'application/json; charset=utf-8'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-no-accept', 'POST', {'Authorization': f'Bearer {pat}', 'Content-Type': JSON}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-ct-text', 'POST', {**H, 'Content-Type': 'text/plain'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-ct-none', 'POST', {'Authorization': f'Bearer {pat}', 'Accept': BOTH}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-ct-empty', 'POST', {'Authorization': f'Bearer {pat}', 'Accept': BOTH, 'Content-Type': ''}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-ct-form', 'POST', {**H, 'Content-Type': 'application/x-www-form-urlencoded'}, 'a=b')
    call('post-ct-upper', 'POST', {**H, 'Content-Type': 'APPLICATION/JSON'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-ct-jsonlike', 'POST', {**H, 'Content-Type': 'application/jsonx'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('post-ct-text-then-bad-body', 'POST', {**H, 'Content-Type': 'text/plain'}, 'not json')
    call('post-bad-accept-and-ct', 'POST', {'Authorization': f'Bearer {pat}', 'Accept': SSE, 'Content-Type': 'text/plain'}, '{}')
    call('trailing-slash', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping"}', path='/api/v1/mcp/')
    call('trailing-slash-put', 'PUT', H, '{}', path='/api/v1/mcp/')

    # ---------------- JSON 解析 ----------------
    call('empty-body', 'POST', H, '')
    call('whitespace-body', 'POST', H, '   \n\t')
    call('malformed', 'POST', H, '{"jsonrpc"')
    call('malformed-2', 'POST', H, '{"jsonrpc":}')
    call('malformed-3', 'POST', H, '{"a":1,}')
    call('malformed-4', 'POST', H, '{"a":1 "b":2}')
    call('malformed-unterminated', 'POST', H, '"unterminated')
    call('malformed-escape', 'POST', H, '{"a":"\\x"}')
    call('malformed-control', 'POST', H, '{"a":"\x01"}')
    call('malformed-extra', 'POST', H, '{"a":1} trailing')
    call('malformed-multiline', 'POST', H, '{\n  "a": 1,\n  "b": ?\n}')
    call('malformed-tru', 'POST', H, 'tru')
    call('malformed-leading-zero', 'POST', H, '01')
    call('nan', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":NaN}}')
    call('infinity', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":Infinity}}')
    call('bad-utf8', 'POST', H, b'{"jsonrpc":"2.0","id":1,"method":"\xff"}')
    call('utf16-body', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping"}'.encode('utf-16'))
    call('bom-body', 'POST', H, b'\xef\xbb\xbf{"jsonrpc":"2.0","id":1,"method":"ping"}')

    # ---------------- JSONRPCMessage 校验 ----------------
    for i, raw in enumerate([
        '42', 'null', 'true', '3.5', '[]', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]',
        '[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"tools/list"}]',
        '[{"jsonrpc":"2.0","method":"notifications/initialized"},{"jsonrpc":"2.0","id":2,"method":"ping"}]', '[1,2]',
        '{}', '{"id":1,"method":"ping"}', '{"jsonrpc":"1.0","id":1,"method":"ping"}', '{"jsonrpc":2.0,"id":1,"method":"ping"}',
        '{"jsonrpc":2,"id":1,"method":"ping"}', '{"jsonrpc":null,"id":1,"method":"ping"}', '{"jsonrpc":true,"id":1,"method":"ping"}',
        '{"jsonrpc":"2.0","id":1}', '{"jsonrpc":"2.0","id":1,"method":5}', '{"jsonrpc":"2.0","id":1,"method":null}',
        '{"jsonrpc":"2.0","id":1,"method":[]}', '{"jsonrpc":"2.0","id":1,"method":{}}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":[]}', '{"jsonrpc":"2.0","id":1,"method":"ping","params":5}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":true}', '{"jsonrpc":"2.0","id":1,"method":"ping","params":"x"}',
        '{"jsonrpc":"2.0","id":1,"result":5}', '{"jsonrpc":"2.0","id":1,"result":[]}',
        '{"jsonrpc":"2.0","id":1,"error":{"code":"x","message":"m"},"method":"ping"}',
        '{"jsonrpc":"2.0","id":1,"error":{"code":1.5,"message":"m"}}', '{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":5}}',
        '{"jsonrpc":"2.0","id":1,"error":{"code":1}}', '{"jsonrpc":"2.0","id":1,"error":{}}', '{"jsonrpc":"2.0","id":1,"error":[]}',
        '{"jsonrpc":"2.0","error":{"code":1,"message":"m"}}', '{"jsonrpc":"2.0","method":5}',
        '{"method":"x","jsonrpc":"2.0","id":1,"params":[1],"extra":{"a":1,"b":[1,2,3],"c":"d"},"z":1}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"a":"' + 'b' * 80 + '"}}',
        '{"jsonrpc":"2.0","id":1,"method":"' + 'x' * 120 + '"}',
        '{"jsonrpc":"2.0","id":"' + 'y' * 120 + '","method":"ping"}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"k":"\\u00e9\\u4e2d\\ud83d\\ude00"}}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"k":"line\\nbreak\\ttab\\\\back\\"quote\'single"}}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"k":"\\u0001\\u001f\\u007f"}}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"k":"it\'s \\"both\\""}}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"k":"\\u2028\\u2029"}}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"a":1,"b":2.5,"c":-0.0,"d":1e2,"e":1.0,"f":10,"g":-3,"h":1e-7,"i":123456789012345678901234567890}}',
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"nested":{"deep":[1,[2,[3,{"x":null}]]],"truthy":[true,false]}}}',
        '{"jsonrpc":"2.0","id":1000000000000000000000000000000,"method":"ping"}',
    ]):
        call(f'validate-{i}', 'POST', H, raw)

    # ---------------- 通知 / 基本 ----------------
    for m in ('notifications/initialized', 'notifications/cancelled', 'notifications/progress', 'notifications/unknown', 'ping', 'tools/list', 'initialize', ''):
        call(f'notif-{m or "empty"}', 'POST', H, json.dumps({'jsonrpc': '2.0', 'method': m}))
    call('notif-cancelled-params', 'POST', H, json.dumps({'jsonrpc': '2.0', 'method': 'notifications/cancelled', 'params': {'requestId': 5, 'reason': 'x'}}))
    call('notif-cancelled-bad-params', 'POST', H, json.dumps({'jsonrpc': '2.0', 'method': 'notifications/cancelled', 'params': 5}))
    call('notif-progress', 'POST', H, json.dumps({'jsonrpc': '2.0', 'method': 'notifications/progress', 'params': {'progressToken': 't', 'progress': 1, 'total': 2}}))
    call('id-null', 'POST', H, '{"jsonrpc":"2.0","id":null,"method":"ping"}')
    call('id-string', 'POST', H, '{"jsonrpc":"2.0","id":"abc","method":"ping"}')
    call('id-float', 'POST', H, '{"jsonrpc":"2.0","id":1.5,"method":"ping"}')
    call('id-array', 'POST', H, '{"jsonrpc":"2.0","id":[1],"method":"ping"}')
    call('id-obj', 'POST', H, '{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}')
    call('id-true', 'POST', H, '{"jsonrpc":"2.0","id":true,"method":"ping"}')
    call('id-zero', 'POST', H, '{"jsonrpc":"2.0","id":0,"method":"ping"}')
    call('id-negative', 'POST', H, '{"jsonrpc":"2.0","id":-5,"method":"ping"}')
    call('id-empty-string', 'POST', H, '{"jsonrpc":"2.0","id":"","method":"ping"}')
    call('id-unicode', 'POST', H, '{"jsonrpc":"2.0","id":"\\u4e2d","method":"ping"}')
    call('id-big', 'POST', H, '{"jsonrpc":"2.0","id":9007199254740993,"method":"ping"}')
    call('ping', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('ping-params', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}')
    call('ping-params-extra', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":1},"extra":true}')
    call('ping-order', 'POST', H, '{"method":"ping","id":7,"jsonrpc":"2.0"}')
    call('unknown-method', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"foo/bar"}')
    call('unknown-notif', 'POST', H, '{"jsonrpc":"2.0","method":"foo/bar"}')
    call('unknown-case', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"PING"}')
    call('unknown-spaced', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":" ping"}')
    call('server-discover', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"server/discover"}')

    # ---------------- 工具 ----------------
    call('tools-call-missing-params', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call"}')
    call('tools-call-empty-params', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}')
    call('tools-call-name-num', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":5}}')
    call('tools-call-name-empty', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":""}}')
    call('tools-call-args-array', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_ledgers","arguments":[]}}')
    call('tools-call-args-null', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_ledgers","arguments":null}}')
    call('tools-call-unknown', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"nope"}}')
    call('tools-call-bad-args', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_ledger_stats","arguments":5}}')
    call('tools-call-missing-required', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_ledger_stats","arguments":{}}}')
    call('tools-call-wrong-type', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_ledger_stats","arguments":{"ledger_id":5}}}')
    call('tools-call-extra-prop', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_ledgers","arguments":{"bogus":1}}}')
    call('tools-call-list-ledgers', 'POST', H, '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"list_ledgers","arguments":{}}}')
    call('tools-call-progress', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_ledgers","arguments":{},"_meta":{"progressToken":"tok1"}}}')
    call('tools-call-task', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_ledgers","arguments":{},"task":{"ttl":1000}}}')
    call('tools-list', 'POST', H, '{"jsonrpc":"2.0","id":7,"method":"tools/list"}')
    call('tools-list-cursor-bogus', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"cursor":"zzz"}}')
    call('tools-list-bad-params', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"cursor":5}}')
    call('tools-list-no-params', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')

    # ---------------- 资源 / 提示 ----------------
    call('resources-list', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/list"}')
    call('resources-list-cursor-bogus', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/list","params":{"cursor":"x"}}')
    call('resources-templates-list', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/templates/list"}')
    call('prompts-list', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"prompts/list"}')
    call('prompts-get', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"prompts/get"}')
    call('prompts-get-unknown', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"nope"}}')
    call('prompts-get-name-num', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":5}}')
    call('prompts-get-missing-args', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"monthly_review"}}')
    call('prompts-get-monthly', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"monthly_review","arguments":{"ledger_id":"nope","period":"2026-05"}}}')
    call('prompts-get-import', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"import_statement","arguments":{"ledger_id":"L1"}}}')
    call('prompts-get-extra-args', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"monthly_review","arguments":{"ledger_id":"L","period":"P","extra":1}}}')
    call('prompts-get-args-null', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"monthly_review","arguments":null}}')
    call('prompts-get-args-array', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"monthly_review","arguments":[]}}')
    call('prompts-get-partial', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"monthly_review","arguments":{"period":"2026-05"}}}')
    call('prompts-get-both', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"import_statement","arguments":{"ledger_id":"L","period":"P"}}}')
    call('resources-read', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read"}')
    call('resources-read-no-uri', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{}}')
    call('resources-read-uri-num', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":5}}')
    call('resources-read-empty-uri', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":""}}')
    call('resources-read-not-url', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"abc"}}')
    call('resources-read-bogus', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"nope://x"}}')
    call('resources-read-missing-id', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"beecount://attachments/nope"}}')
    call('resources-read-export-missing', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"beecount://exports/nope"}}')
    call('resources-read-http-uri', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"http://example.com/x"}}')
    call('resources-read-weird-uri', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"beecount://attachments/../x"}}')
    call('resources-subscribe', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/subscribe","params":{"uri":"beecount://attachments/x"}}')
    call('resources-subscribe-bad', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/subscribe","params":{"uri":"abc"}}')
    call('resources-unsubscribe', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"resources/unsubscribe","params":{"uri":"beecount://attachments/x"}}')
    call('logging-setLevel', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"logging/setLevel","params":{"level":"debug"}}')
    call('logging-setLevel-bad', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"logging/setLevel","params":{"level":"nope"}}')
    call('logging-setLevel-missing', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"logging/setLevel"}')
    call('completion-complete', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"completion/complete","params":{"ref":{"type":"ref/prompt","name":"monthly_review"},"argument":{"name":"period","value":"2026"}}}')
    call('completion-complete-bad', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"completion/complete","params":{"ref":{"type":"x"}}}')
    call('tasks-list', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tasks/list"}')
    call('tasks-get', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"taskId":"t"}}')
    call('tasks-get-bad', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{}}')
    call('tasks-cancel', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tasks/cancel","params":{"taskId":"t"}}')
    call('roots-list', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"roots/list"}')
    call('sampling-createMessage', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"sampling/createMessage","params":{"messages":[],"maxTokens":1}}')
    call('elicitation-create', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"elicitation/create","params":{"message":"m","requestedSchema":{"type":"object"}}}')
    call('notifications-roots-list-changed', 'POST', H, '{"jsonrpc":"2.0","method":"notifications/roots/list_changed"}')

    # ---------------- initialize ----------------
    for i, pv in enumerate(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28', '1999-01-01', '', None, 5, '2025-11-25 ']):
        call(f'init-pv-{i}', 'POST', H, json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': pv, 'capabilities': {}, 'clientInfo': {'name': 'probe', 'version': '1'}}}))
    call('init-no-params', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize"}')
    call('init-null-params', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":null}')
    call('init-empty-params', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}')
    call('init-no-clientInfo', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}')
    call('init-no-capabilities', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"p","version":"1"}}}')
    call('init-clientInfo-empty', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{}}}')
    call('init-clientInfo-partial', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"p"}}}')
    call('init-clientInfo-num', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":5,"version":"1"}}}')
    call('init-capabilities-array', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":[],"clientInfo":{"name":"p","version":"1"}}}')
    call('init-capabilities', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{"roots":{"listChanged":true},"sampling":{}},"clientInfo":{"name":"probe","version":"1.2.3"}}}')
    call('init-clientInfo-extra', 'POST', H, '{"jsonrpc":"2.0","id":3,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{"experimental":{},"elicitation":{},"tasks":{"requests":{"tool":{"blocking":true}}}}, "clientInfo":{"name":"Claude Code","version":"2.0.0"}}}')
    call('init-notif', 'POST', H, '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"p","version":"1"}}}')
    call('init-bad-version-header', 'POST', {**H, 'MCP-Protocol-Version': '2026-07-28'}, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"p","version":"1"}}}')

    # ---------------- 协议版本头 ----------------
    for i, hv in enumerate(['2025-06-18', '2025-11-25', '2024-11-05', '2026-07-28', '1999-01-01', '', '2025-11-25 ', 'latest']):
        call(f'hdr-pv-{i}', 'POST', {**H, 'MCP-Protocol-Version': hv}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('hdr-pv-multi', 'POST', {**H, 'MCP-Protocol-Version': '2025-06-18'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('hdr-pv-notif', 'POST', {**H, 'MCP-Protocol-Version': '1999-01-01'}, '{"jsonrpc":"2.0","method":"notifications/initialized"}')
    stream_call('hdr-pv-get', {**H, 'MCP-Protocol-Version': '1999-01-01'})
    call('hdr-pv-delete', 'DELETE', {**H, 'MCP-Protocol-Version': '1999-01-01'}, None)
    call('hdr-pv-unknown-method', 'POST', {**H, 'MCP-Protocol-Version': '1999-01-01'}, '{"jsonrpc":"2.0","id":1,"method":"foo"}')
    call('hdr-pv-unknown-method-ok', 'POST', {**H, 'MCP-Protocol-Version': '2025-06-18'}, '{"jsonrpc":"2.0","id":1,"method":"foo"}')
    call('hdr-method', 'POST', {**H, 'Mcp-Method': 'ping'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    call('hdr-name', 'POST', {**H, 'Mcp-Name': 'list_ledgers'}, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_ledgers","arguments":{}}}')
    call('meta-pv', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}')
    call('meta-bad', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"_meta":5}}')
    call('meta-progress-num', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"_meta":{"progressToken":7}}}')
    call('meta-progress-obj', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"_meta":{"progressToken":{"a":1}}}}')
    call('meta-task', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"task":{"ttl":"x"}}}')
    call('meta-task-bad', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"task":5}}')
    call('session-id-header', 'POST', {**H, 'Mcp-Session-Id': 'bogus'}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
    stream_call('last-event-id-get', {**H, 'Last-Event-ID': '5'})

    # ---------------- 提示词渲染错误 / 工具参数校验 / 作用域 ----------------
    HR = {'Authorization': f'Bearer {pat_read}', 'Accept': BOTH, 'Content-Type': JSON}
    HW = {'Authorization': f'Bearer {pat_write}', 'Accept': BOTH, 'Content-Type': JSON}
    call('prompts-get-type', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"monthly_review","arguments":{"ledger_id":"L","period":5}}}')
    call('prompts-get-extra-only', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"monthly_review","arguments":{"ledger_id":"L","period":"P","x":1}}}')
    call('prompts-get-import-num', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"import_statement","arguments":{"ledger_id":5}}}')
    call('prompts-get-both-errors', 'POST', H, '{"jsonrpc":"2.0","id":9,"method":"prompts/get","params":{"name":"monthly_review","arguments":{"ledger_id":5,"period":"P","x":1,"y":2}}}')
    call('tools-call-amount-bool', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_transaction","arguments":{"amount":true}}}')
    call('tools-call-amount-zero', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_transaction","arguments":{"amount":0}}}')
    call('tools-call-amount-str', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_transaction","arguments":{"amount":"abc"}}}')
    call('tools-call-amount-inf', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_transaction","arguments":{"amount":"Infinity"}}}')
    call('tools-call-missing-amount', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_transaction","arguments":{}}}')
    call('tools-call-batch-missing', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_transactions","arguments":{}}}')
    call('tools-call-batch-nested', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_transactions","arguments":{"transactions":[{"amount":1,"bogus":2},5,{"amount":"x"}]}}}')
    call('tools-call-manage-action', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"manage_account","arguments":{"action":"zzz","ledger_id":"L"}}}')
    call('tools-call-manage-data-extra', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"manage_account","arguments":{"action":"create","ledger_id":"L","data":{"name":"A","bogus":1}}}}')
    call('tools-call-filters-bad', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"analyze_transactions","arguments":{"ledger_id":"L","filters":{"min_amount":"x"}}}}')
    call('tools-call-list-transactions-noledger', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_transactions","arguments":{"ledger_id":"nope"}}}')
    call('tools-call-search-empty', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"q":"x"}}}')
    call('tools-call-tags-empty', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_tags","arguments":{}}}')
    call('tools-call-read-attachment-missing', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_attachment","arguments":{"file_id":"nope"}}}')
    call('tools-call-list-attachments-noledger', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_attachments","arguments":{"ledger_id":"nope"}}}')
    call('tools-call-context-noledger', 'POST', H, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_bookkeeping_context","arguments":{"ledger_id":"nope"}}}')
    call('tools-call-read-with-write-pat', 'POST', HW, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_ledgers","arguments":{}}}')
    call('tools-call-write-with-read-pat', 'POST', HR, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_transaction","arguments":{"amount":100}}}')
    call('tools-call-read-with-read-pat', 'POST', HR, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_ledgers","arguments":{}}}')
    call('resources-read-read-pat', 'POST', HR, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"beecount://attachments/nope"}}')
    call('resources-read-write-pat', 'POST', HW, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"beecount://attachments/nope"}}')
    call('resources-read-export-write-pat', 'POST', HW, '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"beecount://exports/nope"}}')

    # ---------------- 数据夹具：与 tests/mcp-transport-differential.test.ts 一致 ----------------
    uid = seed_db(email)
    DATA = [
        ('list_ledgers', {}),
        ('get_active_ledger', {}),
        ('list_transactions', {}),
        ('list_transactions', {'ledger_id': 'L1', 'category': '餐饮'}),
        ('get_transaction', {'sync_id': 't1'}),
        ('get_transaction', {'sync_id': 'nope'}),
        ('list_categories', {}),
        ('list_categories', {'kind': 'expense'}),
        ('list_accounts', {}),
        ('list_tags', {}),
        ('list_budgets', {}),
        ('get_ledger_stats', {}),
        ('get_ledger_stats', {'ledger_id': 'L1'}),
        ('get_analytics_summary', {'ledger_id': 'L1', 'scope': 'all'}),
        ('get_analytics_summary', {'ledger_id': 'L1', 'scope': 'month', 'period': '2026-05'}),
        ('search', {'q': '星巴克'}),
        ('list_operations', {'ledger_id': 'L1'}),
        ('list_attachments', {'ledger_id': 'L1'}),
        ('get_account_balances', {'ledger_id': 'L1'}),
        ('analyze_transactions', {'ledger_id': 'L1', 'group_by': 'category'}),
        ('analyze_transactions', {'ledger_id': 'L1', 'group_by': 'category', 'time_zone': 'Asia/Shanghai', 'filters': {'min_amount': 20}}),
        ('list_transaction_sources', {'ledger_id': 'L1', 'sync_id': 't1'}),
        ('reconcile_account', {'ledger_id': 'L1', 'account_id': 'a1', 'at': '2026-05-02T23:59:59Z', 'actual_balance': 1000, 'time_zone': 'UTC'}),
        ('list_workflow_records', {'ledger_id': 'L1', 'kind': 'checkpoint'}),
        ('get_workflow_record', {'record_id': 'cp1'}),
    ]
    for i, (tool, args) in enumerate(DATA):
        call(f'data-{i}-{tool}', 'POST', H, json.dumps({'jsonrpc': '2.0', 'id': 100 + i, 'method': 'tools/call', 'params': {'name': tool, 'arguments': args}}))

# 把 token 替换成占位符（PAT/JWT 每次生成都不同）
for c in cases:
    c['req'] = {k: v.replace(pat, '{PAT}').replace(pat_read, '{PAT_READ}').replace(pat_write, '{PAT_WRITE}').replace(jwt, '{JWT}') for k, v in c['req'].items()}
    if isinstance(c.get('resp'), str):
        c['resp'] = c['resp'].replace(uid, '{UID}')
        # 请求从不带 X-Request-ID：随机 request_id 归一化成占位符
        c['resp'] = re.sub(r'"request_id":"[0-9a-f]{32}"', '"request_id":"{RID}"', c['resp'])
        # Python set 的 repr 顺序受哈希随机化影响：Missing required arguments 的集合按字典序归一化
        def _sort_set(m):
            items = sorted(x.strip() for x in m.group(1).split(',') if x.strip())
            return 'Missing required arguments: {' + ', '.join(items) + '}'
        c['resp'] = re.sub(r'Missing required arguments: \{([^}]*)\}', _sort_set, c['resp'])

with open(os.path.join(OUT_DIR, 'upstream-mcp-transport-golden.json'), 'w', encoding='utf-8') as f:
    json.dump(cases, f, ensure_ascii=False, indent=1)
bad = [c for c in cases if str(c.get('resp', '')).startswith('GENERATOR ERROR')]
print(f"wrote {len(cases)} mcp transport cases -> {os.path.join(OUT_DIR, 'upstream-mcp-transport-golden.json')} (generator errors: {len(bad)})")
