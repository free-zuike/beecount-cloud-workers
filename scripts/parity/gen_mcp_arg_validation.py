#!/usr/bin/env python
"""生成上游 FastMCP 工具参数校验 golden（直接调用各工具的 Pydantic Arguments 模型）。

FastMCP 的 tools/call 在调用工具函数前做两步：pre_parse_json（字符串值尝试 json.loads）
+ arg_model.model_validate，失败时把 ValidationError 原文放进
`Error executing tool {name}: ...` 的 isError 结果。这里不经 HTTP，直接对上游真实模型跑
一批矩阵，记录 Pydantic 错误原文 / 成功时 model_dump_one_level() 的 Python repr
（带 int/float/None/True 区分），供 Worker 侧 schema 驱动的校验器逐字对拍。

用法（在已 checkout 的上游仓库目录下运行，PYTHONPATH 指向上游仓库）：
    python <本文件> <输出文件>
"""
from __future__ import annotations
import json
import os
import sys
import tempfile
import warnings

OUT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(os.getcwd(), 'upstream-mcp-args-golden.json')
tmp = tempfile.mkdtemp(prefix='mcp-args-')
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret-0123456789abcdef0123456789')
os.environ['DATABASE_URL'] = 'sqlite:///' + os.path.join(tmp, 'm.db').replace(os.sep, '/')
os.environ.setdefault('ATTACHMENT_STORAGE_DIR', os.path.join(tmp, 'att'))
sys.path.insert(0, os.getcwd())
warnings.filterwarnings('ignore')

import src.models  # noqa: F401,E402
from src.database import Base, engine  # noqa: E402

Base.metadata.create_all(bind=engine)
from src.mcp.server import mcp  # noqa: E402
from pydantic import ValidationError  # noqa: E402

INF = float('inf')

# (tool, arguments)：arguments 为 None 表示 tools/call 的 arguments: null（→ {}）
CASES = [
    ('get_ledger_stats', {}),
    ('get_ledger_stats', {'ledger_id': 5}),
    ('get_ledger_stats', {'ledger_id': None}),
    ('get_ledger_stats', {'ledger_id': 'x'}),
    ('get_ledger_stats', {'ledger_id': 'null'}),
    ('get_ledger_stats', {'ledger_id': '5'}),
    ('get_ledger_stats', {'ledger_id': 'true'}),
    ('get_ledger_stats', {'ledger_id': [1]}),
    ('get_ledger_stats', {'ledger_id': {'a': 1}}),
    ('get_ledger_stats', {'ledger_id': 1.0}),
    ('get_ledger_stats', {'ledger_id': True}),
    ('get_ledger_stats', {'ledger_id': 10**30}),
    ('get_ledger_stats', {'bogus': 1}),
    ('list_ledgers', None),
    ('list_transactions', {}),
    ('list_transactions', {'limit': 'abc'}),
    ('list_transactions', {'limit': 1.5}),
    ('list_transactions', {'limit': True}),
    ('list_transactions', {'limit': '50'}),
    ('list_transactions', {'limit': ' 50 '}),
    ('list_transactions', {'limit': '5.0'}),
    ('list_transactions', {'limit': '5.5'}),
    ('list_transactions', {'limit': 1e400}),
    ('list_transactions', {'limit': 10**30}),
    ('list_transactions', {'limit': None}),
    ('list_transactions', {'limit': '-3'}),
    ('list_transactions', {'limit': '+3'}),
    ('list_transactions', {'limit': '1_000'}),
    ('list_transactions', {'limit': 1e2}),
    ('list_transactions', {'limit': 0x10}),
    ('list_transactions', {'limit': 1.0}),
    ('list_transactions', {'category_ids': 'x'}),
    ('list_transactions', {'category_ids': [1]}),
    ('list_transactions', {'category_ids': ['a'] * 101}),
    ('list_transactions', {'category_ids': ['a'] * 100}),
    ('list_transactions', {'category_ids': '["a","b"]'}),
    ('list_transactions', {'category_ids': 'null'}),
    ('list_transactions', {'category_ids': {}}),
    ('list_transactions', {'category_ids': ['a', None]}),
    ('list_transactions', {'category_ids': '[]'}),
    ('list_transactions', {'category_ids': ['x', 'y', 'z', 1, 2]}),
    ('list_transactions', {'min_amount': 'abc'}),
    ('list_transactions', {'min_amount': None}),
    ('list_transactions', {'min_amount': '1.5'}),
    ('list_transactions', {'min_amount': 'inf'}),
    ('list_transactions', {'min_amount': True}),
    ('list_transactions', {'min_amount': 'NaN'}),
    ('list_transactions', {'min_amount': '1e5'}),
    ('list_transactions', {'include_children': 'yes'}),
    ('list_transactions', {'include_children': 2}),
    ('list_transactions', {'include_children': 1}),
    ('list_transactions', {'include_children': 1.0}),
    ('list_transactions', {'include_children': 1.5}),
    ('list_transactions', {'include_children': 'True'}),
    ('list_transactions', {'include_children': 'TRUE'}),
    ('list_transactions', {'include_children': None}),
    ('list_transactions', {'include_children': 'on'}),
    ('list_transactions', {'include_children': ' null '}),
    ('list_transactions', {'q': 5}),
    ('list_transactions', {'q': 'true'}),
    ('list_transactions', {'date_from': ''}),
    ('list_transactions', {'tx_type': 'bogus'}),
    ('list_transactions', {'ledger_id': 'x', 'limit': 'abc', 'q': 5, 'category_ids': 'x'}),
    ('create_transaction', {}),
    ('create_transaction', {'amount': True}),
    ('create_transaction', {'amount': 'abc'}),
    ('create_transaction', {'amount': 0}),
    ('create_transaction', {'amount': -5}),
    ('create_transaction', {'amount': '0'}),
    ('create_transaction', {'amount': '5'}),
    ('create_transaction', {'amount': 38.5}),
    ('create_transaction', {'amount': '38.5'}),
    ('create_transaction', {'amount': ' 38.5 '}),
    ('create_transaction', {'amount': 1e400}),
    ('create_transaction', {'amount': '1e400'}),
    ('create_transaction', {'amount': 'Infinity'}),
    ('create_transaction', {'amount': INF}),
    ('create_transaction', {'amount': float('nan')}),
    ('create_transaction', {'amount': None}),
    ('create_transaction', {'amount': [1]}),
    ('create_transaction', {'amount': 1e-7}),
    ('create_transaction', {'amount': 0.00001}),
    ('create_transaction', {'amount': 100}),
    ('create_transaction', {'amount': 1, 'native_amount': True}),
    ('create_transaction', {'amount': 1, 'native_amount': -1}),
    ('create_transaction', {'amount': 1, 'native_amount': '0'}),
    ('create_transaction', {'amount': 1, 'native_amount': None}),
    ('create_transaction', {'amount': 1, 'native_amount': 2.5}),
    ('create_transaction', {'amount': 1, 'tags': 'x'}),
    ('create_transaction', {'amount': 1, 'tags': [1]}),
    ('create_transaction', {'amount': 1, 'tags': '["a"]'}),
    ('create_transaction', {'amount': 1, 'tags': '[]'}),
    ('create_transaction', {'amount': 1, 'tags': '["a", "b"]'}),
    ('create_transaction', {'amount': 1, 'tags': '"x"'}),
    ('create_transaction', {'amount': 1, 'tags': '5'}),
    ('create_transaction', {'amount': 1, 'tags': None}),
    ('create_transaction', {'amount': 1, 'attachments': {}}),
    ('create_transaction', {'amount': 1, 'tx_type': 'bogus'}),
    ('create_transaction', {'amount': 1, 'exclude_from_stats': 2}),
    ('create_transaction', {'amount': 1, 'exclude_from_stats': 'TRUE'}),
    ('create_transaction', {'amount': 1, 'exclude_from_stats': 'true'}),
    ('create_transaction', {'amount': 1, 'exclude_from_stats': 0}),
    ('create_transaction', {'amount': 1, 'bogus': 1}),
    ('create_transaction', {'amount': 1, 'currency': 5, 'note': ['x'], 'ledger_id': {}}),
    ('create_transaction', {'amount': 'x' * 60, 'note': 'y' * 60}),
    ('create_transaction', {'amount': '1', 'note': "it's \"both\""}),
    ('create_transactions', {}),
    ('create_transactions', {'transactions': 5}),
    ('create_transactions', {'transactions': [5]}),
    ('create_transactions', {'transactions': [{'amount': 1, 'bogus': 1}]}),
    ('create_transactions', {'transactions': [{'amount': True}]}),
    ('create_transactions', {'transactions': [{'amount': -1}]}),
    ('create_transactions', {'transactions': [{'amount': INF}]}),
    ('create_transactions', {'transactions': [{'amount': 1, 'tx_type': 'x'}]}),
    ('create_transactions', {'transactions': [{'amount': 1, 'exclude_from_stats': 'yes'}]}),
    ('create_transactions', {'transactions': [{'amount': 1, 'tags': '["a"]'}]}),
    ('create_transactions', {'transactions': [{'amount': 1, 'native_amount': True}]}),
    ('create_transactions', {'transactions': [{'amount': 1, 'tag_ids': 'x'}]}),
    ('create_transactions', {'transactions': [{'amount': 1, 'attachments': [1]}]}),
    ('create_transactions', {'transactions': [{'amount': '5'}]}),
    ('create_transactions', {'transactions': [{'amount': 'abc'}]}),
    ('create_transactions', {'transactions': [{}]}),
    ('create_transactions', {'transactions': [5, {'amount': 1}, {'amount': 'x'}]}),
    ('create_transactions', {'transactions': '[]'}),
    ('create_transactions', {'transactions': '[{"amount": 1}]'}),
    ('create_transactions', {'transactions': '{"amount": 1}'}),
    ('create_transactions', {'transactions': 'null'}),
    ('create_transactions', {'transactions': [{'amount': 1, 'note': 'x' * 30}]}),
    ('manage_account', {}),
    ('manage_account', {'action': 'zzz'}),
    ('manage_account', {'action': 5}),
    ('manage_account', {'action': None}),
    ('manage_account', {'action': 'create'}),
    ('manage_account', {'action': 'create', 'ledger_id': 5}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L'}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': 5}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': []}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'name': ''}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'name': 5}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'name': 'x' * 256}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'billing_day': 0}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'billing_day': 32}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'billing_day': 1.5}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'billing_day': '5'}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'credit_limit': -1}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'card_last_four': '123456789'}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'hidden': 'maybe'}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'bogus': 1}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'initial_balance': 'abc'}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'initial_balance': 100}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'name': 'A', 'hidden': 'true', 'initial_balance': '1.5'}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': 'null'}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': '{"name": "Cash", "billing_day": 31, "bogus": 1}'}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {"name": "Cash", "billing_day": 31, "bogus": 1}}),
    ('manage_account', {'action': 'create', 'ledger_id': 'L', 'data': {'name': 'Cash', 'billing_day': 31, 'hidden': None, 'exclude_from_total': False}}),
    ('manage_category', {'action': 'create', 'ledger_id': 'L', 'data': {'sort_order': 'abc'}}),
    ('manage_tag', {'action': 'create', 'ledger_id': 'L', 'data': {'name': ''}}),
    ('manage_budget', {'action': 'create', 'ledger_id': 'L', 'data': {'amount': 'abc', 'period': 5}}),
    ('manage_ledger', {'action': 'create', 'data': {'month_start_day': 0}}),
    ('manage_ledger', {'action': 'create'}),
    ('manage_ledger', {'action': 'delete', 'ledger_id': 'L', 'confirm': 'no'}),
    ('update_budget', {}),
    ('update_budget', {'amount': 'abc'}),
    ('update_budget', {'budget_id': 5}),
    ('update_budget', {'amount': True}),
    ('update_budget', {'budget_id': 'B', 'amount': -1}),
    ('update_budget', {'budget_id': 'B', 'amount': '1e2'}),
    ('delete_transaction', {}),
    ('delete_transaction', {'sync_id': 'S', 'confirm': 'true'}),
    ('delete_transaction', {'sync_id': 'S', 'expected_revision': 'abc'}),
    ('analyze_transactions', {}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': {'min_amount': 'x'}}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': {'category_ids': 'x'}}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': {}}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': {'category_ids': [1]}}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': []}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': None}),
    ('analyze_transactions', {'ledger_id': 'L', 'group_by': 'x'}),
    ('analyze_transactions', {'ledger_id': 'L', 'top_n': 'abc'}),
    ('analyze_transactions', {'ledger_id': 'L', 'top_n': 1.5}),
    ('analyze_transactions', {'ledger_id': 'L', 'top_n': True}),
    ('analyze_transactions', {'ledger_id': 'L', 'top_n': '100'}),
    ('analyze_transactions', {'ledger_id': 'L', 'comparison': 5}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': '[]'}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': '{"min_amount": 1}'}),
    ('analyze_transactions', {'ledger_id': 'L', 'filters': {'min_amount': 1, 'max_amount': -2, 'include_children': 'x'}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly', 'interval': 0}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly', 'interval': 400}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly', 'interval': 'x'}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly', 'day_of_week': 8}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly', 'name': ''}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly', 'transaction': {'amount': -1}}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly', 'transaction': {'amount': 1, 'bogus': 1}}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly', 'transaction': 'null'}}),
    ('manage_recurring_rule', {'action': 'create', 'ledger_id': 'L', 'data': {'frequency': 'weekly'}}),
    ('preview_import_file', {}),
    ('preview_import_file', {'file_id': 'F', 'mapping': {'datetime_format': 5}}),
    ('preview_import_file', {'file_id': 'F', 'mapping': []}),
    ('preview_import_file', {'file_id': 'F', 'offset': -1}),
    ('preview_import_file', {'file_id': 'F', 'limit': 1.5}),
    ('preview_import_file', {'file_id': 'F', 'offset': 'abc'}),
    ('save_review_item', {'ledger_id': 'L', 'data': {'question': ''}}),
    ('save_review_item', {'ledger_id': 'L', 'data': {'transaction_ids': '["a"]'}}),
    ('save_review_item', {'ledger_id': 'L', 'data': {'answer': 'x' * 8001}}),
    ('save_review_item', {'ledger_id': 'L', 'data': {'question': 'Q', 'status': 'open', 'transaction_ids': ['a', 'b']}}),
    ('save_review_item', {'ledger_id': 'L', 'data': {'question': 'Q', 'status': 'bogus'}}),
    ('save_classification_rule', {'ledger_id': 'L', 'data': {'name': 'N', 'min_amount': 'x', 'max_amount': 'y'}}),
    ('save_classification_rule', {'ledger_id': 'L', 'data': {'name': 'N', 'note_contains': ''}}),
    ('save_classification_rule', {'ledger_id': 'L', 'data': {'name': 'N', 'except_sync_ids': ['a'] * 1001}}),
    ('reconcile_account', {}),
    ('reconcile_account', {'ledger_id': 'L', 'account_id': 'A', 'at': 5, 'actual_balance': 'abc'}),
    ('reconcile_account', {'ledger_id': 'L', 'account_id': 'A', 'at': '2026-01-01', 'actual_balance': True}),
    ('save_reconciliation_checkpoint', {'ledger_id': 'L', 'account_id': 'A', 'at': '2026-01-01', 'actual_balance': 1, 'source_system': ''}),
    ('preview_import', {'ledger_id': 'L', 'candidates': [{'source_system': '', 'source_id': 'S'}]}),
    ('preview_import', {'ledger_id': 'L', 'candidates': [{'source_system': 'S', 'source_id': 'I', 'row_number': 0}]}),
    ('preview_import', {'ledger_id': 'L', 'candidates': [{'source_system': 'S', 'source_id': 'I', 'file_sha256': 'abc'}]}),
    ('preview_import', {'ledger_id': 'L', 'candidates': '[]'}),
    ('preview_import', {'ledger_id': 'L', 'candidates': [{}] * 21}),
    ('preview_import', {'ledger_id': 'L', 'candidates': [{'source_system': 'S', 'source_id': 'I', 'sources': [{'source_system': 'S', 'source_id': 'I'}, {'source_system': 'S'}]}]}),
    ('get_net_worth_history', {'tz_offset_minutes': -721}),
    ('get_net_worth_history', {'tz_offset_minutes': 841}),
    ('get_net_worth_history', {'tz_offset_minutes': '480'}),
    ('search', {}),
    ('search', {'q': 5}),
    ('search', {'q': '', 'limit': 0}),
    ('upload_attachment', {}),
    ('upload_attachment', {'file_name': 5}),
    ('upload_attachment', {'file_name': 'a.png'}),
    ('parse_and_create_from_text', {'text': ''}),
    ('execute_import_plan', {'plan_id': 'P'}),
    ('execute_import_plan', {'plan_id': 'P', 'expected_revision': 'abc', 'confirm': 'x'}),
    ('run_due_recurring_rules', {}),
    ('list_workflow_records', {'ledger_id': 'L', 'kind': 'bogus'}),
    ('list_workflow_records', {'ledger_id': 'L', 'kind': 'export', 'limit': 'x', 'offset': 1.5}),
    ('link_transaction_source', {'ledger_id': 'L', 'sync_id': 'S', 'source': 'null'}),
    ('link_transaction_source', {'ledger_id': 'L', 'sync_id': 'S', 'source': {'source_system': 'S', 'source_id': 'I', 'row_number': '1'}}),
]

tools = {t.name: t for t in mcp._tool_manager.list_tools()}

MAX_SAFE = 2 ** 53 - 1


def enc(value):
    """把 JSON 装不下 / JS 会丢精度或丢失 int-float 区分的数字编成标记对象（TS 侧还原成 PyInt / PyFloat）。"""
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, int):
        return {'__int__': str(value)} if not (-MAX_SAFE <= value <= MAX_SAFE) else value
    if isinstance(value, float):
        if value != value:
            return {'__float__': 'nan'}
        if value in (INF, -INF):
            return {'__float__': 'inf' if value > 0 else '-inf'}
        return {'__float__': repr(value)}
    if isinstance(value, list):
        return [enc(v) for v in value]
    if isinstance(value, dict):
        return {k: enc(v) for k, v in value.items()}
    raise SystemExit(f'unsupported matrix value: {value!r}')


cases = []
for tool, args in CASES:
    t = tools.get(tool)
    if t is None:
        raise SystemExit(f'unknown tool in matrix: {tool}')
    md = t.fn_metadata
    raw = args if args is not None else {}
    try:
        pre = md.pre_parse_json(raw)
        model = md.arg_model.model_validate(pre)
        dumped = model.model_dump_one_level()
        cases.append({'tool': tool, 'args': enc(args), 'ok': True, 'values': str(dumped)})
    except ValidationError as e:
        cases.append({'tool': tool, 'args': enc(args), 'ok': False, 'text': str(e)})

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(cases, f, ensure_ascii=False, indent=1)
    f.write('\n')
print(f'wrote {len(cases)} arg validation cases -> {OUT}')
