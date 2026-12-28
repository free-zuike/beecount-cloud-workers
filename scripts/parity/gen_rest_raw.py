#!/usr/bin/env python
"""生成上游 REST 响应的原始字节 golden（FastAPI 真实 uvicorn HTTP 响应体）。

覆盖：只读数据接口（summary/read/workspace/ledgers/members/sync） + 写接口
（ledger/transaction/batch/account/budget/category/tag、profile/pats/notifications/
attachments/汇率 override、move prepare）。本地 Worker 完整中间件链逐字节比对。

响应体里易变值（uid / UUID / sync_id / token / 时间字段 / request_id）归一成占位符；
跨步骤使用的随机实体 id 用 `{var}` 占位符 + `capture` 元数据传递。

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

import base64
import hashlib
import hmac
import http.client
import json
import re
import struct
import time
import warnings
import logging
logging.disable(logging.CRITICAL)
from _upstream_server import UpstreamServer

warnings.filterwarnings('ignore')


def seed_db(email: str) -> str:
    from datetime import datetime, timezone
    from src.database import SessionLocal
    from src.models import (
        BackupRun, Device, ExchangeRateCache, Ledger, LedgerMember, ReadBudgetProjection,
        ReadTxProjection, SyncChange, User, UserAccountProjection, UserCategoryProjection,
        UserTagProjection,
    )
    now = datetime(2026, 5, 1, tzinfo=timezone.utc)
    with SessionLocal() as db:
        user = db.query(User).filter(User.email == email).one()
        user.is_admin = True
        uid = user.id
        # 上游启动 bootstrap 会创建 owner@example.com（Workers setup 流程属架构例外），清掉以便对齐
        for extra in db.query(User).filter(User.email == 'owner@example.com').all():
            db.delete(extra)
        db.flush()
        db.add(Ledger(id='L1-i', external_id='L1', user_id=uid, name='主账本', currency='CNY',
                      month_start_day=1, created_at=now))
        db.add(LedgerMember(ledger_id='L1-i', user_id=uid, role='owner', joined_at=now))
        db.add(Device(id='raw-device', user_id=uid, name='Raw Device', platform='web',
                      app_version='1.0.0', created_at=now, last_seen_at=now))
        db.add(ExchangeRateCache(
            base_currency='CNY', rate_date='2026-05-01', source='seed',
            payload_json={'USD': '7.2', 'EUR': '7.8'},
            fetched_at=datetime.now(timezone.utc),
        ))
        db.add(BackupRun(
            id=1, user_id=uid, schedule_id=None,
            started_at=datetime(2026, 5, 1, 1, 0, tzinfo=timezone.utc),
            finished_at=datetime(2026, 5, 1, 1, 5, tzinfo=timezone.utc),
            status='succeeded', backup_filename='raw-backup.tar.gz',
            bytes_total=1234, error_message=None, log_text='raw log',
        ))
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
        for idx, (sync, kind, amount, day, cat, acc, note) in enumerate([
            ('l2t1', 'income', 100.0, '2026-01-10', 'c2', 'a2', None),
            ('l2t2', 'expense', 30.0, '2026-02-10', 'c1', 'a1', None),
            ('l2t3', 'expense', 20.0, '2026-03-10', 'c1', 'a2', None),
        ]):
            db.add(ReadTxProjection(
                sync_id=sync, ledger_id='L2-i', user_id=uid, tx_type=kind, amount=amount,
                happened_at=datetime.fromisoformat(f'{day}T03:00:00+00:00'),
                note=note, category_sync_id=cat,
                category_name={'c1': '餐饮', 'c2': '工资'}.get(cat or ''),
                category_kind={'c1': 'expense', 'c2': 'income'}.get(cat or ''),
                account_sync_id=acc,
                account_name={'a1': '现金', 'a2': '招行'}.get(acc or ''),
                currency_code='CNY', tx_index=idx, created_by_user_id=uid,
                source_change_id=0, exclude_from_stats=False, exclude_from_budget=False,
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


AI_CONFIG = {
    'providers': [{'id': 'p1', 'apiKey': 'sk-test', 'baseUrl': 'https://example.com/v1',
                   'textModel': 'glm-4-flash', 'visionModel': 'glm-4v-flash'}],
    'binding': {'textProviderId': 'p1', 'visionProviderId': 'p1'},
}
AI_DRAFT = {
    'type': 'expense', 'amount': 38.0, 'currency': 'CNY', 'happened_at': '2026-05-20',
    'category_name': '餐饮', 'account_name': '现金', 'note': '午饭',
    'tags': ['出差'], 'confidence': 'high',
}

def totp_code(secret: str) -> str:
    sec = (secret or '').strip().replace(' ', '').upper()
    padded = sec + '=' * ((8 - len(sec) % 8) % 8)
    key = base64.b32decode(padded)
    counter = int(time.time() // 30)
    digest = hmac.new(key, struct.pack('>Q', counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = (struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7FFFFFFF) % 1000000
    return f'{code:06d}'


VOLATILE_FIELDS = (
    'exported_at', 'updated_at', 'generated_at', 'server_time',
    'server_timestamp', 'created_at', 'expires_at', 'last_used_at',
    'last_seen_at', 'revoked_at', 'next_due_at', 'time', 'lastSeenAt', 'joined_at', 'enabled_at',
    'fetched_at', 'next_run_at', 'last_run_at', 'last_test_at',
    'ts', 'last_checked_at', 'last_updated_at', 'started_at', 'finished_at',
)


def normalize_body(text: str, uid: str, case_name: str = '') -> str:
    text = text.replace(uid, '{UID}')
    text = re.sub(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}',
                  '{UUID}', text)
    text = re.sub(r'\b(?:tx|acc|cat|tag|bgt)_[0-9a-f]{4,}', '{SYNC_ID}', text)
    text = re.sub(r'bcmcp_[A-Za-z0-9_-]{4,}', '{TOKEN}', text)
    text = re.sub(r'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', '{JWT}', text)
    text = re.sub(r'imp_[0-9a-f]{24}', '{IMPORT_TOKEN}', text)
    if case_name.startswith('invite'):
        for key, ph in (('code', '{INVITE_CODE}'), ('formatted_code', '{FORMATTED_CODE}'), ('share_url', '{SHARE_URL}')):
            text = re.sub(rf'("{key}"\s*:\s*")[^"]*(")',
                          lambda m, p=ph: m.group(1) + p + m.group(2), text)
    for key in VOLATILE_FIELDS:
        text = re.sub(
            rf'("{key}"\s*:\s*")[^"]*(")',
            lambda m, k=key: m.group(1) + '{TIME}' + m.group(2),
            text,
        )
    text = re.sub(r'("file_path"\s*:\s*")[^"]*(")', lambda m: m.group(1) + '{FILE_PATH}' + m.group(2), text)
    text = re.sub(r'("image_id"\s*:\s*")[^"]*(")', lambda m: m.group(1) + '{IMAGE_ID}' + m.group(2), text)
    for key, ph in (('secret', '{TOTP_SECRET}'), ('qr_code_uri', '{QR_CODE_URI}')):
        text = re.sub(rf'("{key}"\s*:\s*")[^"]*(")',
                      lambda m, p=ph: m.group(1) + p + m.group(2), text)
    text = re.sub(r'("recovery_codes"\s*:\s*\[)[^\]]*(\])',
                  lambda m: m.group(1) + '"{RECOVERY_CODE}"' + m.group(2), text)
    text = re.sub(r'"request_id":"[0-9a-f]{32}"', '"request_id":"{RID}"', text)
    text = re.sub(r'("days_since_first_tx"\s*:\s*)\d+', lambda m: m.group(1) + '"{DAYS}"', text)
    text = re.sub(r'("latency_ms"\s*:\s*)\d+', lambda m: m.group(1) + '"{LATENCY}"', text)
    text = re.sub(r'("shownAt"\s*:\s*)\d+', lambda m: m.group(1) + '"{MS}"', text)
    if case_name == 'net_worth_history':
        def _trim_series(m):
            entries = re.findall(r'\{[^{}]*\}', m.group(1))
            kept = [e for e in entries if re.search(r'"bucket":"(\d{4}-\d{2})"', e).group(1) <= '2026-03']
            return '"series":[' + ','.join(kept) + ']'
        text = re.sub(r'"series":\[(.*?)\]', _trim_series, text)
    if case_name == 'version':
        text = re.sub(r'("version"\s*:\s*")[^"]*(")',
                      lambda m: m.group(1) + '{VERSION}' + m.group(2), text)
    return text


def subst_vars(value, variables: dict[str, str]):
    if isinstance(value, str):
        out = value
        for k, v in variables.items():
            out = out.replace('{' + k + '}', v)
        return out
    if isinstance(value, list):
        return [subst_vars(v, variables) for v in value]
    if isinstance(value, dict):
        return {k: subst_vars(v, variables) for k, v in value.items()}
    return value


def extract_path(obj, path: str):
    cur = obj
    for part in path.split('.'):
        if isinstance(cur, list):
            cur = cur[int(part)]
        elif isinstance(cur, dict):
            cur = cur.get(part)
        else:
            return None
        if cur is None:
            return None
    return cur


# 隔离附件目录：差分门禁会把多个生成器指向同一个 ATTACHMENT_STORAGE_DIR，
# 其他生成器遗留的文件会让 data-cleanup/scan 的磁盘孤儿列表不稳定。
import tempfile
import shutil
_raw_attach_tmp = tempfile.mkdtemp(prefix='parity-rest-raw-')
os.environ['ATTACHMENT_STORAGE_DIR'] = os.path.join(_raw_attach_tmp, 'attachments')
os.makedirs(os.environ['ATTACHMENT_STORAGE_DIR'], exist_ok=True)
os.environ['RAG_INDEX_CACHE_DIR'] = os.path.join(_raw_attach_tmp, 'rag-index')
os.environ['RAG_INDEX_SOURCE_URL'] = ''
os.environ['RCLONE_CONFIG_PATH'] = os.path.join(_raw_attach_tmp, 'rclone.conf')
os.environ['RESTORE_DIR'] = os.path.join(_raw_attach_tmp, 'restore')
os.environ['BACKUP_STAGING_DIR'] = os.path.join(_raw_attach_tmp, 'backup-staging')

cases = []
with UpstreamServer() as srv:
    port = srv.port
    from src.routers.ai import parse_tx_image as _pti, parse_tx_text as _ptt

    async def _fake_chat_json(**kwargs):
        return {'tx_drafts': [AI_DRAFT]}

    _pti.call_chat_json = _fake_chat_json
    _ptt.call_chat_json = _fake_chat_json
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
    _restore_status_dir = os.path.join(os.environ['RESTORE_DIR'], '1')
    os.makedirs(_restore_status_dir, exist_ok=True)
    with open(os.path.join(_restore_status_dir, 'status.json'), 'w', encoding='utf-8') as _sf:
        json.dump({
            'run_id': 1, 'phase': 'done',
            'started_at': '2026-05-01T01:00:00+00:00',
            'finished_at': '2026-05-01T01:05:00+00:00',
            'bytes_total': 1234, 'bytes_downloaded': 1234,
            'error_message': None, 'extracted_path': '/tmp/raw-restore',
            'source_remote_id': None, 'source_remote_name': None,
            'backup_filename': 'raw-backup.tar.gz',
        }, _sf)
    jwt_header = {'Authorization': f'Bearer {jwt}'}
    app_jwt_header = {'Authorization': f'Bearer {app_jwt}'}

    def step(name, method, path, body=None, auth='web', capture=None, auth_var=None,
             multipart=None, binary=False, headers=None, arch_binary=False):
        return {'name': name, 'method': method, 'path': path, 'body': body,
                'auth': auth, 'capture': capture or {}, 'auth_var': auth_var,
                'multipart': multipart, 'binary': binary, 'headers': headers,
                'arch_binary': arch_binary}

    steps = [
        # ---------------- 只读数据接口 ----------------
        step('summary', 'GET', '/api/v1/read/summary?ledger_id=L1'),
        step('ledgers', 'GET', '/api/v1/read/ledgers'),
        step('ledger_detail', 'GET', '/api/v1/read/ledgers/L1'),
        step('ledger_stats', 'GET', '/api/v1/read/ledgers/L1/stats'),
        step('transactions', 'GET', '/api/v1/read/ledgers/L1/transactions'),
        step('transactions_filtered', 'GET', '/api/v1/read/ledgers/L1/transactions?tx_type=expense&limit=3&offset=1'),
        step('accounts', 'GET', '/api/v1/read/ledgers/L1/accounts'),
        step('categories', 'GET', '/api/v1/read/ledgers/L1/categories'),
        step('tags', 'GET', '/api/v1/read/ledgers/L1/tags'),
        step('budgets', 'GET', '/api/v1/read/ledgers/L1/budgets'),
        step('budgets_usage', 'GET', '/api/v1/read/ledgers/L1/budgets/usage'),
        step('workspace_csv', 'GET', '/api/v1/read/workspace/transactions.csv?ledger_id=L1&tx_ids=t1&tx_ids=t3'),
        step('ledger_counts', 'GET', '/api/v1/read/workspace/ledger-counts?ledger_id=L1'),
        step('net_worth_history', 'GET', '/api/v1/read/workspace/net-worth-history?ledger_id=L2&tz_offset_minutes=0'),
        step('exchange_rates', 'GET', '/api/v1/read/exchange-rates?base=cny'),
        step('exchange_rate_overrides', 'GET', '/api/v1/read/exchange-rate-overrides'),
        step('workspace_transactions', 'GET', '/api/v1/read/workspace/transactions?ledger_id=L1'),
        step('workspace_accounts', 'GET', '/api/v1/read/workspace/accounts?ledger_id=L1'),
        step('workspace_categories', 'GET', '/api/v1/read/workspace/categories?ledger_id=L1'),
        step('workspace_tags', 'GET', '/api/v1/read/workspace/tags?ledger_id=L1'),
        step('workspace_analytics_month', 'GET', '/api/v1/read/workspace/analytics?ledger_id=L1&scope=month&period=2026-05&tz_offset_minutes=0&natural_month=true'),
        step('workspace_analytics_all', 'GET', '/api/v1/read/workspace/analytics?ledger_id=L1&scope=all&tz_offset_minutes=0&natural_month=true'),
        step('workspace_attachments', 'GET', '/api/v1/read/workspace/attachments?ledger_id=L1'),
        step('shared_resources', 'GET', '/api/v1/ledgers/L1/shared-resources'),
        step('members', 'GET', '/api/v1/ledgers/L1/members'),
        step('member_stats_all', 'GET', '/api/v1/ledgers/L1/member-stats?scope=all&tz_offset_minutes=0'),
        step('invites', 'GET', '/api/v1/ledgers/L1/invites'),
        step('sync_pull', 'GET', '/api/v1/sync/pull?since=0'),
        step('sync_full', 'GET', '/api/v1/sync/full?ledger_id=L1'),
        step('sync_ledgers', 'GET', '/api/v1/sync/ledgers'),
        step('recurring_rules_list', 'GET', '/api/v1/ledgers/L1/recurring-rules'),
        # ---------------- move prepare（403 web / 200 app） ----------------
        step('move_prepare_web_forbidden', 'POST', '/api/v1/write/ledgers/L1/transactions/batch/move/prepare',
             {'target_ledger_id': 'L2', 'transaction_ids': ['t2']}, 'web'),
        step('move_prepare', 'POST', '/api/v1/write/ledgers/L1/transactions/batch/move/prepare',
             {'target_ledger_id': 'L2', 'transaction_ids': ['t2']}, 'app'),
        # ---------------- 写接口：ledger ----------------
        step('ledger_create', 'POST', '/api/v1/write/ledgers',
             {'ledger_id': 'L9X', 'ledger_name': '新账本', 'currency': 'CNY', 'month_start_day': 1}),
        step('ledger_meta_update', 'PATCH', '/api/v1/write/ledgers/L9X/meta',
             {'base_change_id': 0, 'ledger_name': '新账本改名', 'currency': 'USD', 'month_start_day': 5}),
        # ---------------- 写接口：account ----------------
        step('account_create', 'POST', '/api/v1/write/ledgers/L1/accounts',
             {'base_change_id': 0, 'name': '新账户', 'account_type': 'bank', 'currency': 'CNY',
              'initial_balance': 50.0, 'credit_limit': 1000.0, 'billing_day': 10,
              'payment_due_day': 20, 'billing_day_rule': 'next_cycle', 'bank_name': '招行',
              'card_last_four': '1234', 'hidden': False, 'exclude_from_total': False},
             capture={'last_account': 'entity_id'}),
        step('account_update', 'PATCH', '/api/v1/write/ledgers/L1/accounts/{last_account}',
             {'base_change_id': 0, 'name': '新账户改名', 'note': '备注', 'initial_balance': 75.0}),
        step('account_delete', 'DELETE', '/api/v1/write/ledgers/L1/accounts/{last_account}',
             {'base_change_id': 0}),
        # ---------------- 写接口：transaction ----------------
        step('transaction_create', 'POST', '/api/v1/write/ledgers/L1/transactions',
             {'base_change_id': 0, 'tx_type': 'expense', 'amount': 25.5,
              'happened_at': '2026-05-16T12:00:00Z', 'note': '新增交易',
              'category_name': '餐饮', 'category_kind': 'expense', 'account_name': '现金',
              'tags': ['出差'], 'exclude_from_stats': False, 'exclude_from_budget': False},
             capture={'last_tx': 'entity_id'}),
        step('transaction_update', 'PATCH', '/api/v1/write/ledgers/L1/transactions/{last_tx}',
             {'base_change_id': 0, 'amount': 30.0, 'note': '改后'}),
        step('transaction_delete', 'DELETE', '/api/v1/write/ledgers/L1/transactions/{last_tx}',
             {'base_change_id': 0}),
        # ---------------- 写接口：batch ----------------
        step('batch_create', 'POST', '/api/v1/write/ledgers/L1/transactions/batch',
             {'base_change_id': 0, 'transactions': [
                 {'tx_type': 'expense', 'amount': 12.0, 'happened_at': '2026-05-17T12:00:00Z'},
                 {'tx_type': 'income', 'amount': 20.0, 'happened_at': '2026-05-18T12:00:00Z'},
             ], 'auto_ai_tag': False},
             capture={'batch_tx': 'created_sync_ids.0'}),
        step('batch_delete', 'POST', '/api/v1/write/ledgers/L1/transactions/batch/delete',
             {'base_change_id': 0, 'tx_ids': ['{batch_tx}']}),
        # ---------------- 写接口：category / tag / budget ----------------
        step('category_create', 'POST', '/api/v1/write/ledgers/L1/categories',
             {'base_change_id': 0, 'name': '新分类', 'kind': 'expense', 'level': 1,
              'sort_order': 5, 'icon': '☕'},
             capture={'last_category': 'entity_id'}),
        step('category_update', 'PATCH', '/api/v1/write/ledgers/L1/categories/{last_category}',
             {'base_change_id': 0, 'name': '新分类改名', 'sort_order': 6}),
        step('category_delete', 'DELETE', '/api/v1/write/ledgers/L1/categories/{last_category}',
             {'base_change_id': 0}),
        step('tag_create', 'POST', '/api/v1/write/ledgers/L1/tags',
             {'base_change_id': 0, 'name': '新标签', 'color': '#112233'},
             capture={'last_tag': 'entity_id'}),
        step('tag_update', 'PATCH', '/api/v1/write/ledgers/L1/tags/{last_tag}',
             {'base_change_id': 0, 'name': '新标签改名', 'color': '#445566'}),
        step('tag_delete', 'DELETE', '/api/v1/write/ledgers/L1/tags/{last_tag}',
             {'base_change_id': 0}),
        step('budget_create', 'POST', '/api/v1/write/ledgers/L1/budgets',
             {'base_change_id': 0, 'type': 'category', 'category_id': 'c2', 'amount': 300.0,
              'period': 'monthly', 'start_day': 1, 'enabled': True},
             capture={'last_budget': 'entity_id'}),
        step('budget_update', 'PATCH', '/api/v1/write/ledgers/L1/budgets/{last_budget}',
             {'base_change_id': 0, 'amount': 400.0}),
        step('budget_delete', 'DELETE', '/api/v1/write/ledgers/L1/budgets/{last_budget}',
             {'base_change_id': 0}),
        # ---------------- 汇率 override ----------------
        step('fx_override_put', 'PUT', '/api/v1/write/exchange-rate-overrides',
             {'base_currency': 'CNY', 'quote_currency': 'USD', 'rate': '0.14'}),
        step('fx_override_delete', 'DELETE',
             '/api/v1/write/exchange-rate-overrides?base_currency=CNY&quote_currency=USD', None),
        # ---------------- profile / pats / notifications / attachments ----------------
        step('profile_me', 'GET', '/api/v1/profile/me'),
        step('profile_mcp_calls', 'GET', '/api/v1/profile/mcp-calls'),
        step('profile_patch', 'PATCH', '/api/v1/profile/me',
             {'display_name': '测试用户', 'income_is_red': True, 'primary_currency': 'CNY'}),
        step('pat_create', 'POST', '/api/v1/profile/pats',
             {'name': 'ci-pat', 'scopes': ['mcp:read'], 'expires_in_days': 30},
             capture={'last_pat': 'id'}),
        step('pats_list', 'GET', '/api/v1/profile/pats'),
        step('pat_update', 'PATCH', '/api/v1/profile/pats/{last_pat}', {'name': 'ci-pat-renamed'}),
        step('pat_delete', 'DELETE', '/api/v1/profile/pats/{last_pat}', None),
        step('notifications_list', 'GET', '/api/v1/notifications'),
        step('notifications_read', 'POST', '/api/v1/notifications/read', {'ids': ['nope']}),
        step('attachment_batch_exists', 'POST', '/api/v1/attachments/batch-exists',
             {'ledger_id': 'L1', 'sha256_list': ['a' * 64]}),
        step('attachment_upload', 'POST', '/api/v1/attachments/upload',
             multipart={
                 'fields': {'ledger_id': 'L1'},
                 'file': {'field': 'file', 'name': 'receipt.png', 'mime': 'image/png',
                          'content_base64': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='},
             },
             capture={'upload_file_id': 'file_id', 'uploaded_sha': 'sha256'}),
        step('attachment_batch_exists_after', 'POST', '/api/v1/attachments/batch-exists',
             {'ledger_id': 'L1', 'sha256_list': ['{uploaded_sha}']}),
        step('category_icon_upload', 'POST', '/api/v1/attachments/category-icons/upload',
             multipart={
                 'fields': {},
                 'file': {'field': 'file', 'name': 'icon.png', 'mime': 'image/png',
                          'content_base64': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='},
             },
             capture={'icon_file_id': 'file_id'}),
        step('attachment_download', 'GET', '/api/v1/attachments/{upload_file_id}', binary=True),
        step('import_upload', 'POST', '/api/v1/import/upload',
             multipart={
                 'fields': {'target_ledger_id': 'L1'},
                 'file': {
                     'name': 'test.csv', 'mime': 'text/csv',
                     'content_base64': base64.b64encode((
                         'Type,Category,Subcategory,Amount,Account,From Account,To Account,Note,Time,Tags,Attachments\n'
                         'Expense,Food,Lunch,35.00,招行,,,星巴克,2024-05-01 12:30:00,,\n'
                         'Expense,Food,Coffee,28.00,微信,,,瑞幸,2024-05-02 09:15:00,,\n'
                         'Income,Salary,,8000.00,招行,,,5月工资,2024-05-05 18:00:00,,\n'
                     ).encode('utf-8')).decode('ascii'),
                 },
             },
             capture={'import_token': 'import_token'}),
        step('import_preview', 'POST', '/api/v1/import/{import_token}/preview',
             {'target_ledger_id': 'L1'}),
        step('import_delete', 'DELETE', '/api/v1/import/{import_token}', None),
        # ---------------- 写接口：ledger delete ----------------
        step('ledger_delete', 'DELETE', '/api/v1/write/ledgers/L9X', {'base_change_id': 0}),
        # ---------------- admin ----------------
        step('admin_users', 'GET', '/api/v1/admin/users'),
        step('admin_overview', 'GET', '/api/v1/admin/overview'),
        step('admin_devices', 'GET', '/api/v1/admin/devices'),
        step('admin_devices_online', 'GET', '/api/v1/admin/devices/online'),
        step('admin_health', 'GET', '/api/v1/admin/health'),
        step('admin_logs', 'GET', '/api/v1/admin/logs'),
        step('admin_rag_refresh', 'POST', '/api/v1/admin/rag/refresh'),
        step('admin_rag_status', 'GET', '/api/v1/admin/rag/status'),
        step('docs_index_status', 'GET', '/api/v1/ai/docs-index/status'),
        step('admin_rag_refresh_success', 'POST', '/api/v1/admin/rag/refresh'),
        step('docs_index_status_success', 'GET', '/api/v1/ai/docs-index/status'),
        step('ai_test_provider', 'POST', '/api/v1/ai/test-provider',
             {'provider': {'apiKey': 'sk-test', 'baseUrl': 'https://example.com/v1',
                           'textModel': 'test-model'}, 'capability': 'text'}),
        step('ai_ask', 'POST', '/api/v1/ai/ask',
             {'query': '如何导出账本？', 'locale': 'zh'}),
        step('ai_ask_success', 'POST', '/api/v1/ai/ask',
             {'query': '怎么开 2FA', 'locale': 'zh'}),
        step('admin_data_cleanup_scan', 'GET', '/api/v1/admin/data-cleanup/scan'),
        step('admin_sync_errors', 'GET', '/api/v1/admin/sync/errors'),
        step('admin_backup_remotes', 'GET', '/api/v1/admin/backup/remotes'),
        step('admin_backup_schedules', 'GET', '/api/v1/admin/backup/schedules'),
        step('admin_backup_runs', 'GET', '/api/v1/admin/backup/runs'),
        step('admin_backup_run_detail', 'GET', '/api/v1/admin/backup/runs/1'),
        step('admin_backup_run_missing', 'GET', '/api/v1/admin/backup/runs/999'),
        step('admin_backup_restores', 'GET', '/api/v1/admin/backup/restores'),
        step('admin_backup_restore_detail', 'GET', '/api/v1/admin/backup/restores/1'),
        step('admin_backup_restore_delete', 'DELETE', '/api/v1/admin/backup/restores/1', None),
        step('admin_backup_restore_after_delete', 'GET', '/api/v1/admin/backup/restores/1'),
        step('admin_backups_artifacts', 'GET', '/api/v1/admin/backups/artifacts'),
        step('admin_backup_rclone_config_empty', 'GET', '/api/v1/admin/backup/rclone-config'),
        step('admin_backup_remote_create', 'POST', '/api/v1/admin/backup/remotes',
             {'name': 'raw-s3', 'backend_type': 's3',
              'config': {'endpoint': 'https://s3.example.com', 'access_key_id': 'AK',
                         'secret_access_key': 'SK', 'region': 'us-east-1', 'bucket': 'bucket'},
              'encrypted': False}),
        step('admin_backup_remotes_after_create', 'GET', '/api/v1/admin/backup/remotes'),
        step('admin_backup_remote_reveal', 'GET', '/api/v1/admin/backup/remotes/1/reveal'),
        step('admin_backup_remote_update', 'PATCH', '/api/v1/admin/backup/remotes/1',
             {'config': {'bucket': 'bucket2'}}),
        step('admin_backup_rclone_config_after', 'GET', '/api/v1/admin/backup/rclone-config'),
        step('admin_backup_schedule_create', 'POST', '/api/v1/admin/backup/schedules',
             {'name': 'daily', 'cron_expr': '0 3 * * *', 'retention_days': 7,
              'include_attachments': False, 'enabled': True, 'remote_ids': [1]}),
        step('admin_backup_schedules_after_create', 'GET', '/api/v1/admin/backup/schedules'),
        step('admin_backup_schedule_update', 'PATCH', '/api/v1/admin/backup/schedules/1',
             {'name': 'daily2', 'enabled': False}),
        step('admin_backup_remote2_create', 'POST', '/api/v1/admin/backup/remotes',
             {'name': 'raw-s3-2', 'backend_type': 's3',
              'config': {'endpoint': 'https://s3.example.com', 'access_key_id': 'AK',
                         'secret_access_key': 'SK', 'region': 'us-east-1', 'bucket': 'bucket'},
              'encrypted': False}),
        step('admin_backup_schedule2_create', 'POST', '/api/v1/admin/backup/schedules',
             {'name': 'run-now', 'cron_expr': '0 3 * * *', 'retention_days': 7,
              'include_attachments': False, 'enabled': True, 'remote_ids': [2]}),
        step('admin_backup_schedule_run_now', 'POST', '/api/v1/admin/backup/schedules/2/run-now', None),
        step('admin_backup_schedule_run_now_missing', 'POST', '/api/v1/admin/backup/schedules/999/run-now', None),
        step('admin_backup_schedule_delete', 'DELETE', '/api/v1/admin/backup/schedules/1', None),
        step('admin_backup_remote_test_missing', 'POST', '/api/v1/admin/backup/remotes/999/test', None),
        step('admin_backup_remote_delete', 'DELETE', '/api/v1/admin/backup/remotes/1', None),
        step('admin_backup_prepare_restore_missing', 'POST', '/api/v1/admin/backup/runs/999/prepare-restore', None),
        step('admin_debug_snapshot', 'GET', '/api/v1/admin/debug/snapshot/L1'),
        step('admin_user_create', 'POST', '/api/v1/admin/users',
             {'email': 'admin-created@example.com', 'password': 'password123',
              'is_admin': False, 'is_enabled': True},
             capture={'admin_user_id': 'id'}),
        step('admin_user_patch', 'PATCH', '/api/v1/admin/users/{admin_user_id}',
             {'is_enabled': False}),
        step('admin_user_password', 'POST', '/api/v1/admin/users/{admin_user_id}/password',
             {'admin_password': 'password123', 'new_password': 'newpassword123'}),
        step('admin_user_delete', 'DELETE', '/api/v1/admin/users/{admin_user_id}', None),
        step('admin_data_cleanup_clean', 'POST', '/api/v1/admin/data-cleanup/clean',
             {'records': []}),
        step('move_batch', 'POST', '/api/v1/write/ledgers/L1/transactions/batch/move',
             {'target_ledger_id': 'L2', 'items': [{'sync_id': 't2', 'revision': 1}]}, 'app',
             headers={'X-Device-ID': 'raw-device', 'Idempotency-Key': 'raw-move-t2'}),
        step('recurring_rule_create', 'POST', '/api/v1/ledgers/L1/recurring-rules',
             {'action': 'create', 'client_id': '11111111-1111-4111-8111-111111111111',
              'data': {'name': '房租', 'transaction': {'amount': 32.0, 'note': 'rent'},
                       'frequency': 'monthly', 'starts_at': '2030-01-01',
                       'day_of_month': 5, 'time_zone': 'UTC'},
              'confirm': True}),
        step('recurring_rules_after', 'GET', '/api/v1/ledgers/L1/recurring-rules'),
        # ---------------- 第二个用户 / 邀请 / 成员 / 转让 ----------------
        step('user2_register', 'POST', '/api/v1/auth/register',
             {'email': 'member@example.com', 'password': 'password123',
              'client_type': 'web', 'device_name': 'CI'},
             capture={'user2_id': 'user.id', 'user2_token': 'access_token', 'user2_device_id': 'device_id'}),
        step('invite_create', 'POST', '/api/v1/ledgers/L1/invites',
             {'role': 'editor', 'expires_in_hours': 24},
             capture={'invite_code': 'code'}),
        step('invite_preview', 'POST', '/api/v1/invites/{invite_code}/preview', None),
        step('invite_accept', 'POST', '/api/v1/invites/{invite_code}/accept', None,
             auth_var='user2_token'),
        step('invites_after_accept', 'GET', '/api/v1/ledgers/L1/invites'),
        step('invite_create2', 'POST', '/api/v1/ledgers/L1/invites',
             {'role': 'editor', 'expires_in_hours': 24},
             capture={'invite_code2': 'code'}),
        step('invites_with_active', 'GET', '/api/v1/ledgers/L1/invites'),
        step('invite_revoke', 'DELETE', '/api/v1/ledgers/L1/invites/{invite_code2}', None),
        step('members_after_accept', 'GET', '/api/v1/ledgers/L1/members'),
        step('member_role_update', 'PATCH', '/api/v1/ledgers/L1/members/{user2_id}', {'role': 'editor'}),
        step('transfer_ownership', 'POST', '/api/v1/ledgers/L1/transfer',
             {'new_owner_user_id': '{user2_id}'}),
        step('member_self_leave', 'DELETE', '/api/v1/ledgers/L1/members/{UID}', None),
        step('members_after_leave', 'GET', '/api/v1/ledgers/L1/members', None, auth_var='user2_token'),
        # ---------------- 设备 / 公共探针 / auth 流程 ----------------
        step('devices_list', 'GET', '/api/v1/devices'),
        step('device_sync_health', 'GET', '/api/v1/devices/{user2_device_id}/sync-health', None, auth_var='user2_token'),
        step('device_revoke', 'POST', '/api/v1/devices/{user2_device_id}/revoke', None, auth_var='user2_token'),
        step('healthz', 'GET', '/healthz'),
        step('ready', 'GET', '/ready'),
        step('web_config', 'GET', '/api/v1/web-config'),
        step('version', 'GET', '/api/v1/version'),
        step('auth_login', 'POST', '/api/v1/auth/login',
             {'email': 'rest-raw@example.com', 'password': 'password123',
              'client_type': 'web', 'device_name': 'CI2'},
             capture={'login_token': 'access_token', 'login_refresh': 'refresh_token'}),
        step('auth_refresh', 'POST', '/api/v1/auth/refresh',
             {'refresh_token': '{login_refresh}'},
             capture={'refresh2': 'refresh_token'}),
        step('auth_logout', 'POST', '/api/v1/auth/logout',
             {'refresh_token': '{refresh2}'}, auth_var='login_token'),
        step('ai_parse_text', 'POST', '/api/v1/ai/parse-tx-text',
             {'text': '午饭38元', 'ledger_id': 'L1', 'locale': 'zh'}),
        step('ai_parse_image', 'POST', '/api/v1/ai/parse-tx-image',
             multipart={'fields': {'ledger_id': 'L1', 'locale': 'zh'},
                        'file': {'field': 'image', 'name': 'receipt.png', 'mime': 'image/png',
                                 'content_base64': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='}}),
        step('twofa_status_before', 'GET', '/api/v1/auth/2fa/status'),
        step('twofa_setup', 'POST', '/api/v1/auth/2fa/setup', None,
             capture={'twofa_secret': 'secret'}),
        step('twofa_confirm', 'POST', '/api/v1/auth/2fa/confirm', {'code': '{twofa_totp}'}),
        step('twofa_status_after', 'GET', '/api/v1/auth/2fa/status'),
        step('twofa_recovery_regenerate', 'POST', '/api/v1/auth/2fa/recovery-codes/regenerate',
             {'code': '{twofa_totp}'}),
        step('twofa_login', 'POST', '/api/v1/auth/login',
             {'email': 'rest-raw@example.com', 'password': 'password123',
              'client_type': 'web', 'device_name': 'CI3'},
             capture={'challenge_token': 'challenge_token'}),
        step('twofa_verify', 'POST', '/api/v1/auth/2fa/verify',
             {'challenge_token': '{challenge_token}', 'method': 'totp', 'code': '{twofa_totp}',
              'device_name': 'CI3', 'client_type': 'web'}),
        step('twofa_disable', 'POST', '/api/v1/auth/2fa/disable',
             {'password': 'password123', 'code': '{twofa_totp}'}),
        step('twofa_status_disabled', 'GET', '/api/v1/auth/2fa/status'),
        step('avatar_upload', 'POST', '/api/v1/profile/avatar',
             multipart={
                 'fields': {},
                 'file': {'field': 'file', 'name': 'avatar.png', 'mime': 'image/png',
                          'content_base64': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='},
             }),
        step('avatar_get', 'GET', '/api/v1/profile/avatar/{UID}', binary=True),
        step('sync_push', 'POST', '/api/v1/sync/push',
             {'device_id': 'raw-device',
              'changes': [{
                  'ledger_id': 'L2', 'entity_type': 'account', 'entity_sync_id': 'accpush1',
                  'action': 'upsert', 'updated_at': '2026-05-20T00:00:00Z',
                  'payload': {'syncId': 'accpush1', 'name': '推送账户', 'type': 'cash',
                              'currency': 'CNY', 'initialBalance': 10.0},
              }]}, 'app'),
        step('sync_push_snapshot', 'POST', '/api/v1/sync/push',
             {'device_id': 'raw-device',
              'changes': [{
                  'ledger_id': 'L2', 'entity_type': 'ledger_snapshot', 'entity_sync_id': 'L2',
                  'action': 'upsert', 'updated_at': '2026-05-20T00:00:00Z',
                  'payload': {'content': '{"ledgerName":"目标账本","currency":"CNY","count":0,"items":[],"accounts":[],"categories":[],"tags":[]}'},
              }]}, 'app'),
        step('backup_create', 'POST', '/api/v1/admin/backups/create',
             {'ledger_id': 'L2', 'note': 'raw-create'}, capture={'created_snapshot_id': 'snapshot_id'}),
        step('backup_restore_created', 'POST', '/api/v1/admin/backups/restore',
             {'snapshot_id': '{created_snapshot_id}'}),
        step('backup_upload_snapshot', 'POST', '/api/v1/admin/backups/upload-snapshot',
             {'ledger_id': 'L2',
              'payload': {'ledgerName': '目标账本', 'currency': 'CNY', 'count': 0,
                          'items': [], 'accounts': [], 'categories': [], 'tags': []},
              'note': 'raw-upload', 'metadata': {'channel': 'raw'}},
             capture={'uploaded_snapshot_id': 'snapshot_id'}),
        step('backup_upload_db', 'POST', '/api/v1/admin/backups/upload-db',
             multipart={
                 'fields': {'ledger_id': 'L2', 'note': 'raw-db', 'metadata': '{"channel":"raw"}'},
                 'file': {'field': 'file', 'name': 'raw.sqlite3', 'mime': 'application/octet-stream',
                          'content_base64': 'c3FsaXRlLXBheWxvYWQ='},
             }),
        step('backup_artifacts_after', 'GET', '/api/v1/admin/backups/artifacts?ledger_id=L2'),
        step('backup_restore_uploaded', 'POST', '/api/v1/admin/backups/restore',
             {'snapshot_id': '{uploaded_snapshot_id}'}),
        step('import_upload_exec', 'POST', '/api/v1/import/upload',
             multipart={
                 'fields': {'target_ledger_id': 'L2'},
                 'file': {
                     'name': 'exec.csv', 'mime': 'text/csv',
                     'content_base64': base64.b64encode((
                         'Type,Category,Subcategory,Amount,Account,From Account,To Account,Note,Time,Tags,Attachments\n'
                         'Expense,Food,Lunch,35.00,招行,,,星巴克,2024-05-01 12:30:00,,\n'
                         'Expense,Food,Coffee,28.00,微信,,,瑞幸,2024-05-02 09:15:00,,\n'
                     ).encode('utf-8')).decode('ascii'),
                 },
             },
             capture={'exec_import_token': 'import_token'}),
        step('import_preview_exec', 'POST', '/api/v1/import/{exec_import_token}/preview',
             {'target_ledger_id': 'L2'}),
        step('import_execute', 'POST', '/api/v1/import/{exec_import_token}/execute', None,
             headers={'X-Device-ID': 'raw-device'}),
        step('admin_backup_prepare_restore', 'POST', '/api/v1/admin/backup/runs/1/prepare-restore', None),
        step('attachment_thumbnail', 'GET', '/api/v1/attachments/{upload_file_id}/thumbnail', arch_binary=True),
        step('metrics', 'GET', '/metrics'),
        step('annual_story', 'GET',
             '/api/v1/read/ledgers/L24/annual-story?year=2024&zone=Asia/Shanghai'),
        step('annual_story_preview', 'GET',
             '/api/v1/read/ledgers/L24/annual-story?year=2024&zone=Asia/Shanghai&preview=true'),
        step('annual_story_invalid_zone', 'GET',
             '/api/v1/read/ledgers/L24/annual-story?year=2024&zone=Invalid/Zone'),
        step('annual_story_missing_year', 'GET',
             '/api/v1/read/ledgers/L24/annual-story?zone=Asia/Shanghai'),
        step('annual_reminder_status', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'status', 'year': 2024}),
        step('annual_reminder_claim', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'claim', 'year': 2024}),
        step('annual_reminder_claim_again', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'claim', 'year': 2024}),
        step('annual_reminder_view', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'view', 'year': 2024}),
        step('annual_reminder_mute', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'mute', 'year': 2024}),
        step('annual_reminder_claim_muted', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'claim', 'year': 2025}),
        step('annual_reminder_undo', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'undo', 'year': 2024}),
        step('annual_reminder_enable', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'enable', 'year': 2024}),
        step('annual_reminder_hide', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'hide', 'year': 2027}),
        step('annual_reminder_invalid_year', 'POST', '/api/v1/profile/annual-reminder',
             {'action': 'claim', 'year': 1900}),
    ]

    variables: dict[str, str] = {'UID': uid}
    for st in steps:
        name = st['name']
        method = st['method']
        if name in ('twofa_confirm', 'twofa_verify', 'twofa_disable', 'twofa_recovery_regenerate'):
            variables['twofa_totp'] = totp_code(variables.get('twofa_secret', ''))
        path = subst_vars(st['path'], variables)
        body_obj = st['body']
        mp = st.get('multipart')
        template_body = json.dumps(body_obj, ensure_ascii=False) if body_obj is not None else None
        req_body_obj = subst_vars(body_obj, variables) if body_obj is not None else None
        req_body = json.dumps(req_body_obj, ensure_ascii=False) if req_body_obj is not None else None
        auth = st.get('auth', 'web')
        auth_var = st.get('auth_var')
        if auth_var:
            headers = {'Authorization': f'Bearer {variables.get(auth_var, "")}', 'Accept': 'application/json'}
        else:
            headers = {**(app_jwt_header if auth == 'app' else jwt_header), 'Accept': 'application/json'}
        if req_body is not None:
            headers['Content-Type'] = 'application/json'
        req_headers = subst_vars(st.get('headers') or {}, variables)
        headers.update(req_headers)
        raw_body = req_body.encode('utf-8') if req_body is not None else None
        if mp:
            boundary = '----beecountrawboundary'
            chunks = []
            for k, v in mp['fields'].items():
                chunks.append((
                    f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'
                ).encode())
            f = mp['file']
            fbytes = base64.b64decode(f['content_base64'])
            chunks.append((
                f'--{boundary}\r\nContent-Disposition: form-data; name="{f.get('field', 'file')}"; filename="{f["name"]}"\r\n'
                f'Content-Type: {f["mime"]}\r\n\r\n'
            ).encode())
            chunks.append(fbytes)
            chunks.append(f'\r\n--{boundary}--\r\n'.encode())
            raw_body = b''.join(chunks)
            headers['Content-Type'] = f'multipart/form-data; boundary={boundary}'
        if name == 'annual_story':
            from datetime import datetime as _dt, timezone as _tz
            from src.database import SessionLocal
            from src.models import Ledger as _Ledger, LedgerMember as _LM, ReadTxProjection as _RTx
            with SessionLocal() as _db:
                if _db.get(_Ledger, 'L24-i') is None:
                    _created = _dt(2024, 1, 1, tzinfo=_tz.utc)
                    _db.add(_Ledger(
                        id='L24-i', external_id='L24', user_id=uid, name='年度账本',
                        currency='CNY', month_start_day=10, created_at=_created,
                    ))
                    _db.add(_LM(ledger_id='L24-i', user_id=uid, role='owner', joined_at=_created))
                    _rows = [
                        ('ann1', 'income', 1.05, '2023-01-09T16:00:00Z', 'c2', '工资', 'income', 0, 0),
                        ('ann2', 'expense', 1.05, '2024-01-09T16:00:00Z', 'c1', '餐饮', 'expense', 0, 0),
                        ('ann3', 'expense', 1.05, '2024-02-29T08:00:00Z', 'c1', '餐饮', 'expense', 1, 0),
                        ('ann4', 'transfer', 1.05, '2024-06-10T00:00:00Z', 'c1', '餐饮', 'expense', 0, 0),
                        ('ann5', 'income', 1.05, '2025-01-09T15:59:59Z', 'c2', '工资', 'income', 0, 0),
                        ('ann6', 'expense', 1.05, '2025-01-09T16:00:00Z', 'c1', '餐饮', 'expense', 0, 0),
                    ]
                    for _idx, (_sid, _kind, _amt, _when, _cat, _cname, _ckind, _exs, _exb) in enumerate(_rows):
                        _db.add(_RTx(
                            sync_id=_sid, ledger_id='L24-i', user_id=uid, tx_type=_kind,
                            amount=_amt, happened_at=_dt.fromisoformat(_when.replace('Z', '+00:00')),
                            note='PRIVATE_NOTE', category_sync_id=_cat, category_name=_cname,
                            category_kind=_ckind, account_sync_id='a1', account_name='现金',
                            currency_code='CNY', native_amount=None, tx_index=_idx,
                            created_by_user_id=uid, source_change_id=0,
                            exclude_from_stats=bool(_exs), exclude_from_budget=bool(_exb),
                        ))
                    _db.commit()
        if name == 'admin_rag_refresh_success':
            class _FakeStatus:
                def __init__(self):
                    self._d = {
                        'source': 'runtime-cache', 'corpus_hash': 'raw-hash',
                        'embedding_model': 'BAAI/bge-m3',
                        'languages': {
                            'zh': {'build_time': '2026-12-24T15:22:43Z', 'chunk_count': 1, 'dim': 2},
                            'en': {'build_time': '2026-12-24T15:22:43Z', 'chunk_count': 1, 'dim': 2},
                        },
                        'last_checked_at': '2026-12-28T00:00:00+00:00',
                        'last_updated_at': '2026-12-28T00:00:00+00:00',
                        'last_error': None, 'remote_corpus_hash': 'raw-hash',
                        'is_latest': True,
                    }
                def as_dict(self):
                    return dict(self._d)
            class _FakeService:
                async def refresh(self):
                    return _FakeStatus()
                def status(self):
                    return _FakeStatus()
            import src.routers.admin as _admin_mod
            import src.routers.ai.ask as _ask_mod
            _fake_svc = _FakeService()
            _admin_mod.get_docs_refresh_service = lambda: _fake_svc
            _ask_mod.get_docs_refresh_service = lambda: _fake_svc
        if name == 'admin_logs':
            import logging as _logging
            from src.logging_ring import get_ring_buffer as _get_ring_buffer
            _buf = _get_ring_buffer()
            if _buf is not None:
                _buf._buffer.clear()
                _buf._seq = 0
            _logging.disable(_logging.NOTSET)
            _logging.getLogger('raw.test').info('hello raw log')
            _logging.getLogger('src.routers.sync').warning(
                'sync warn raw',
                extra={'user_id': uid, 'ledger_id': 'L1-i', 'device_id': 'raw-device'},
            )
            _logging.disable(_logging.CRITICAL)
        if name == 'ai_ask_success':
            from src.database import SessionLocal
            from src.models import UserProfile
            with SessionLocal() as _db:
                _prof = _db.query(UserProfile).filter(UserProfile.user_id == uid).one_or_none()
                if _prof is None:
                    _prof = UserProfile(user_id=uid)
                    _db.add(_prof)
                _prof.ai_config_json = json.dumps(AI_CONFIG)
                _db.commit()
            from types import SimpleNamespace as _NS
            import src.routers.ai.ask as _askmod
            _chunk = _NS(
                doc_path='security/two-factor.md#0', doc_title='2FA 启用',
                section='section-0', content='chunk 0 content about 2FA setup step 0',
                url='https://count.beejz.com/docs/security/two-factor#0',
            )
            class _FakeDocsIndex:
                is_empty = False
                def hybrid_search(self, *, query, query_vector, k):
                    return [_NS(chunk=_chunk)]
            _askmod.get_docs_index = lambda locale: _FakeDocsIndex()
            async def _fake_embed(query):
                return [0.1, 0.1]
            async def _fake_stream(*, config, messages, timeout=30.0):
                yield '在'
                yield '个人资料页'
                yield '点开 2FA。'
            _askmod.embed_query = _fake_embed
            _askmod.stream_chat_completion = _fake_stream
        if name == 'ai_test_provider':
            import src.routers.ai.test_provider as _tpm
            async def _fake_test_text(*_args, **_kwargs):
                return 'hi-reply'
            _tpm._test_text = _fake_test_text
        if name == 'ai_parse_text':
            from src.database import SessionLocal
            from src.models import UserProfile
            with SessionLocal() as _db:
                _prof = _db.query(UserProfile).filter(UserProfile.user_id == uid).one_or_none()
                if _prof is not None:
                    _prof.ai_config_json = json.dumps(AI_CONFIG)
                    _db.commit()
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
        try:
            conn.request(method, path, body=raw_body, headers=headers)
            r = conn.getresponse()
            raw_bytes = r.read()
            raw = raw_bytes.decode('utf-8', 'replace')
            if st.get('capture'):
                try:
                    parsed = json.loads(raw)
                    for var, src in st['capture'].items():
                        val = extract_path(parsed, src)
                        if isinstance(val, str):
                            variables[var] = val
                except Exception:  # noqa: BLE001
                    pass
            case = {
                'name': name,
                'method': method,
                'path': st['path'] if body_obj is not None or '{' in st['path'] else path,
                'status': r.status,
                'content_type': (r.getheader('content-type') or ''),
            }
            if st.get('arch_binary'):
                case['body_arch'] = True
            elif st.get('binary'):
                case['body_base64'] = base64.b64encode(raw_bytes).decode('ascii')
            else:
                case['body'] = normalize_body(raw, uid, name)
            if body_obj is not None:
                case['request_body'] = template_body
            if mp:
                case['multipart'] = mp
            if st.get('headers'):
                case['request_headers'] = st['headers']
            if auth != 'web' and not auth_var:
                case['auth'] = auth
            if auth_var:
                case['auth_var'] = auth_var
            if st.get('capture'):
                case['capture'] = st['capture']
            cases.append(case)
        except Exception as exc:  # noqa: BLE001
            cases.append({'name': name, 'path': path, 'status': 0,
                          'error': f'{type(exc).__name__}: {exc}', 'body': ''})
        finally:
            conn.close()

shutil.rmtree(_raw_attach_tmp, ignore_errors=True)
out = os.path.join(OUT_DIR, 'upstream-rest-raw-golden.json')
with open(out, 'w', encoding='utf-8', newline='\n') as f:
    json.dump({'cases': cases}, f, ensure_ascii=False, indent=1)
    f.write('\n')
bad = [c for c in cases if c.get('status') == 0]
print(f'wrote {len(cases)} rest raw cases -> {out} (errors: {len(bad)})')
