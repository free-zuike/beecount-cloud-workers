#!/usr/bin/env python
"""生成上游 REST 数据响应的原始字节 golden（FastAPI 真实 uvicorn HTTP 响应体）。

用于校验本地 Worker 的 REST JSON 原始文本与上游逐字节一致（不只是解析后的 JSON）：
浮点整数值 `8000.0`、键顺序、时间格式、字段顺序等。

与 gen_mcp_transport.py 相同的做法：真实 uvicorn + ORM 种子夹具，客户端直接发 HTTP。
响应体里易变字段（uid / exported_at / updated_at / server_time）归一成占位符。

用法（在 upstream 仓库目录运行）：
    python <本文件> <fixtures目录>
"""
from __future__ import annotations
import os
import sys

OUT_DIR = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(os.getcwd(), 'tests', 'fixtures')
os.makedirs(OUT_DIR, exist_ok=True)
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret')
sys.path.insert(0, os.getcwd())
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import http.client
import json
import re
import warnings
from _upstream_server import UpstreamServer

warnings.filterwarnings('ignore')


def seed_db(email: str) -> str:
    from datetime import datetime, timezone
    from src.database import SessionLocal
    from src.models import (
        Ledger, LedgerMember, ReadBudgetProjection, ReadTxProjection, SyncChange, User,
        UserAccountProjection, UserCategoryProjection, UserTagProjection,
    )
    now = datetime(2026, 5, 1, tzinfo=timezone.utc)
    with SessionLocal() as db:
        user = db.query(User).filter(User.email == email).one()
        uid = user.id
        db.add(Ledger(id='L1-i', external_id='L1', user_id=uid, name='主账本', currency='CNY',
                      month_start_day=1, created_at=now))
        db.add(LedgerMember(ledger_id='L1-i', user_id=uid, role='owner', joined_at=now))
        db.add(Ledger(id='L2-i', external_id='L2', user_id=uid, name='目标账本', currency='CNY',
                      month_start_day=1, created_at=datetime(2026, 5, 2, tzinfo=timezone.utc)))
        db.add(LedgerMember(ledger_id='L2-i', user_id=uid, role='owner',
                            joined_at=datetime(2026, 5, 2, tzinfo=timezone.utc)))
        db.add(UserCategoryProjection(sync_id='c1', user_id=uid, name='餐饮', kind='expense',
                                      sort_order=1, icon='🍜'))
        db.add(UserCategoryProjection(sync_id='c2', user_id=uid, name='工资', kind='income',
                                      sort_order=2))
        db.add(UserAccountProjection(sync_id='a1', user_id=uid, name='现金', account_type='cash',
                                     currency='CNY', initial_balance=100.0, credit_limit=500.0, hidden=False))
        db.add(UserAccountProjection(sync_id='a2', user_id=uid, name='招行', account_type='bank',
                                     currency='CNY', initial_balance=0.0, credit_limit=2000.0, hidden=False))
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
                attachments_json=('[{"fileName":"receipt.jpg","originalName":"receipt.jpg"}]'
                                  if sync == 't1' else None),
                tx_index=idx, created_by_user_id=uid, source_change_id=1,
                exclude_from_stats=(sync == 't4'), exclude_from_budget=(sync == 't5'),
            ))
        db.add(ReadBudgetProjection(
            ledger_id='L1-i', sync_id='b1', user_id=uid, budget_type='total',
            category_sync_id=None, amount=500.0, period='monthly', start_day=1, enabled=True,
            source_change_id=0,
        ))
        db.add(ReadBudgetProjection(
            ledger_id='L1-i', sync_id='b2', user_id=uid, budget_type='category',
            category_sync_id='c1', amount=100.0, period='monthly', start_day=1, enabled=True,
            source_change_id=0,
        ))
        db.add(SyncChange(
            user_id=uid, ledger_id='L1-i', scope='ledger', entity_type='transaction',
            entity_sync_id='t1', action='upsert',
            payload_json={
                'syncId': 't1', 'type': 'expense', 'amount': 38.0,
                'happenedAt': '2026-05-02T03:30:00Z', 'note': '星巴克',
                'excludeFromStats': False, 'excludeFromBudget': False,
                'categoryId': 'c1', 'categoryName': '餐饮', 'categoryKind': 'expense',
                'accountId': 'a1', 'accountName': '现金',
                'currencyCode': 'CNY', 'nativeAmount': None,
                'createdByUserId': uid, 'updatedByUserId': uid,
            },
            updated_at=now, updated_by_device_id=None, updated_by_user_id=uid,
        ))
        db.commit()
        return uid


VOLATILE_FIELDS = ('exported_at', 'updated_at', 'generated_at', 'server_time')


def normalize_body(text: str, uid: str) -> str:
    text = text.replace(uid, '{UID}')
    for key in VOLATILE_FIELDS:
        text = re.sub(
            rf'("{key}"\s*:\s*")[^"]*(")',
            lambda m, k=key: m.group(1) + '{TIME}' + m.group(2),
            text,
        )
    text = re.sub(r'"request_id":"[0-9a-f]{32}"', '"request_id":"{RID}"', text)
    return text


cases = []
with UpstreamServer() as srv:
    port = srv.port
    api = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    email = 'rest-raw@example.com'
    for path, body in (
        ('/api/v1/auth/register', {'email': email, 'password': 'password123', 'client_type': 'web', 'device_name': 'CI'}),
        ('/api/v1/auth/login', {'email': email, 'password': 'password123', 'client_type': 'web'}),
    ):
        api.request('POST', path, body=json.dumps(body).encode(),
                    headers={'Accept': 'application/json', 'Content-Type': 'application/json'})
        r = api.getresponse()
        txt = r.read().decode('utf-8', 'replace')
        if path.endswith('/login'):
            jwt = json.loads(txt)['access_token']
    api.request('POST', '/api/v1/auth/login',
                body=json.dumps({'email': email, 'password': 'password123',
                                 'client_type': 'app', 'device_name': 'CI'}).encode(),
                headers={'Accept': 'application/json', 'Content-Type': 'application/json'})
    r = api.getresponse()
    app_jwt = json.loads(r.read().decode('utf-8', 'replace'))['access_token']
    api.close()
    uid = seed_db(email)
    jwt_header = {'Authorization': f'Bearer {jwt}'}
    app_jwt_header = {'Authorization': f'Bearer {app_jwt}'}

    calls = [
        ('summary', '/api/v1/read/summary?ledger_id=L1'),
        ('ledgers', '/api/v1/read/ledgers'),
        ('ledger_detail', '/api/v1/read/ledgers/L1'),
        ('ledger_stats', '/api/v1/read/ledgers/L1/stats'),
        ('transactions', '/api/v1/read/ledgers/L1/transactions'),
        ('transactions_filtered', '/api/v1/read/ledgers/L1/transactions?tx_type=expense&limit=3&offset=1'),
        ('accounts', '/api/v1/read/ledgers/L1/accounts'),
        ('categories', '/api/v1/read/ledgers/L1/categories'),
        ('tags', '/api/v1/read/ledgers/L1/tags'),
        ('budgets', '/api/v1/read/ledgers/L1/budgets'),
        ('exchange_rate_overrides', '/api/v1/read/exchange-rate-overrides'),
        ('workspace_transactions', '/api/v1/read/workspace/transactions?ledger_id=L1'),
        ('workspace_accounts', '/api/v1/read/workspace/accounts?ledger_id=L1'),
        ('workspace_categories', '/api/v1/read/workspace/categories?ledger_id=L1'),
        ('workspace_tags', '/api/v1/read/workspace/tags?ledger_id=L1'),
        ('workspace_analytics_month', '/api/v1/read/workspace/analytics?ledger_id=L1&scope=month&period=2026-05&tz_offset_minutes=0&natural_month=true'),
        ('workspace_analytics_all', '/api/v1/read/workspace/analytics?ledger_id=L1&scope=all&tz_offset_minutes=0&natural_month=true'),
        ('workspace_attachments', '/api/v1/read/workspace/attachments?ledger_id=L1'),
        ('shared_resources', '/api/v1/ledgers/L1/shared-resources'),
        ('members', '/api/v1/ledgers/L1/members'),
        ('member_stats_all', '/api/v1/ledgers/L1/member-stats?scope=all&tz_offset_minutes=0'),
        ('invites', '/api/v1/ledgers/L1/invites'),
        ('sync_pull', '/api/v1/sync/pull?since=0'),
        ('sync_ledgers', '/api/v1/sync/ledgers'),
        ('move_prepare_web_forbidden', '/api/v1/write/ledgers/L1/transactions/batch/move/prepare', 'POST',
         {'target_ledger_id': 'L2', 'transaction_ids': ['t2']}, 'web'),
        ('move_prepare', '/api/v1/write/ledgers/L1/transactions/batch/move/prepare', 'POST',
         {'target_ledger_id': 'L2', 'transaction_ids': ['t2']}, 'app'),
    ]
    for item in calls:
        name, path = item[0], item[1]
        method = item[2] if len(item) > 2 else 'GET'
        req_body = json.dumps(item[3], ensure_ascii=False) if len(item) > 3 and item[3] is not None else None
        auth = item[4] if len(item) > 4 else 'web'
        req_headers = {**(app_jwt_header if auth == 'app' else jwt_header), 'Accept': 'application/json'}
        if req_body is not None:
            req_headers['Content-Type'] = 'application/json'
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
        try:
            conn.request(method, path, body=req_body.encode('utf-8') if req_body is not None else None,
                         headers=req_headers)
            r = conn.getresponse()
            body = r.read().decode('utf-8', 'replace')
            case = {
                'name': name,
                'method': method,
                'path': path,
                'status': r.status,
                'content_type': (r.getheader('content-type') or ''),
                'body': normalize_body(body, uid),
            }
            if req_body is not None:
                case['request_body'] = req_body
            if auth != 'web':
                case['auth'] = auth
            cases.append(case)
        except Exception as exc:  # noqa: BLE001
            cases.append({'name': name, 'path': path, 'status': 0, 'error': f'{type(exc).__name__}: {exc}', 'body': ''})
        finally:
            conn.close()

out = os.path.join(OUT_DIR, 'upstream-rest-raw-golden.json')
with open(out, 'w', encoding='utf-8', newline='\n') as f:
    json.dump({'cases': cases}, f, ensure_ascii=False, indent=1)
    f.write('\n')
bad = [c for c in cases if c.get('status') == 0]
print(f'wrote {len(cases)} rest raw cases -> {out} (errors: {len(bad)})')
