#!/usr/bin/env python
"""生成上游 FastAPI/Pydantic query/path/header 校验矩阵 golden。

用法（在已 checkout 的上游仓库目录下运行，PYTHONPATH 指向上游仓库）：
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

import json, os, sys, typing, copy, warnings
os.environ.setdefault('REGISTRATION_ENABLED', 'true')
os.environ.setdefault('JWT_SECRET', 'test-secret')
warnings.filterwarnings('ignore')

from pydantic import BaseModel, TypeAdapter, ValidationError
from fastapi.routing import APIRoute
from fastapi.dependencies.utils import request_params_to_args
from starlette.datastructures import QueryParams, Headers
from urllib.parse import quote
from src.main import app

def walk(routes, prefix=''):
    out = []
    for r in routes:
        tn = type(r).__name__
        if tn == '_IncludedRouter':
            out += walk(r.original_router.routes, prefix + (r.include_context.prefix or ''))
        elif isinstance(r, APIRoute):
            out.append((prefix + r.path, r))
    return out

ROUTES = walk(app.routes)

def json_safe(value):
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [json_safe(v) for v in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)

def clean_errors(errs):
    out = []
    for e in errs:
        e = dict(e)
        e.pop('url', None)
        out.append(json_safe(e))
    return out

def get_body_model(r):
    bf = getattr(r, 'body_field', None)
    if not bf:
        return None
    try:
        tp = bf.field_info.annotation
    except Exception:
        tp = None
    if isinstance(tp, type) and issubclass(tp, BaseModel):
        return tp
    core = getattr(bf, '_type_adapter', None)
    cls = core.core_schema.get('cls') if core and hasattr(core, 'core_schema') else None
    if isinstance(cls, type) and issubclass(cls, BaseModel):
        return cls
    return None

def field_annotation(field):
    fi = field.field_info
    ann = getattr(fi, 'annotation', None)
    if ann is None:
        ann = getattr(field, 'annotation', None)
    return ann

def unwrap_optional(tp):
    origin = typing.get_origin(tp)
    if origin is typing.Union or str(origin) == 'types.UnionType':
        args = [a for a in typing.get_args(tp) if a is not type(None)]
        if len(args) == 1:
            return args[0]
    return tp

def metadata_vals(field):
    fi = getattr(field, 'field_info', field)
    meta = getattr(fi, 'metadata', []) or []
    out = {'ge': None, 'le': None, 'gt': None, 'lt': None, 'min_length': None, 'max_length': None, 'pattern': None}
    for m in meta:
        for k in out:
            v = getattr(m, k, None)
            if v is not None:
                out[k] = v
    return out

def valid_scalar(tp, field=None):
    tp = unwrap_optional(tp)
    md = metadata_vals(field) if field is not None else {'ge': None, 'le': None, 'gt': None, 'lt': None, 'min_length': None, 'max_length': None, 'pattern': None}
    origin = typing.get_origin(tp)
    args = typing.get_args(tp)
    if origin is typing.Literal:
        return args[0]
    if tp in (int,):
        v = 1
        if md['ge'] is not None: v = max(v, md['ge'])
        if md['gt'] is not None: v = max(v, md['gt'] + 1)
        if md['le'] is not None: v = min(v, md['le'])
        if md['lt'] is not None: v = min(v, md['lt'] - 1)
        return v
    if tp is float:
        return 1.0
    if tp is bool:
        return True
    if tp is str:
        if md['pattern']:
            pat = md['pattern']
            if '[A-Za-z]{3,8}' in pat:
                return 'USD'
            if 'ok|error' in pat:
                return 'ok'
            return 'x'
        n = max(1, md['min_length'] or 1)
        if md['max_length'] is not None:
            n = min(n, md['max_length'])
        return 'x' * n
    if tp.__name__ in ('datetime', 'date'):
        import datetime as _dt
        return '2026-01-01T00:00:00' if tp.__name__ == 'datetime' else '2026-01-01'
    if getattr(tp, '__name__', '') == 'UUID':
        return '12345678-1234-5678-1234-567812345678'
    if origin in (list, typing.List):
        inner = args[0] if args else str
        min_len = md['min_length'] or 0
        return [valid_scalar(inner) for _ in range(max(1, min_len))] if min_len else []
    if origin in (dict, typing.Dict):
        return {}
    if isinstance(tp, type) and issubclass(tp, BaseModel):
        return sample_model(tp)
    return 'x'

def sample_model(model, depth=0):
    if depth > 5:
        return {}
    data = {}
    for name, f in model.model_fields.items():
        if not f.is_required():
            continue
        data[f.alias or name] = valid_scalar(f.annotation, f)
    return data

def valid_body_for(route):
    model = get_body_model(route)
    if model is None:
        return None
    overrides = {
        'MoveRequest': {'target_ledger_id': 'L2', 'items': [{'sync_id': 's1', 'revision': 0}]},
    }
    base = overrides.get(model.__name__)
    if base is None:
        base = sample_model(model)
        # custom validators / cross-field fallbacks
        if model.__name__ == 'UserAdminCreateRequest':
            base = {'email': 'new@example.com', 'password': 'secret'}
        elif model.__name__ == 'AuthRegisterRequest':
            base = {'email': 'new@example.com', 'password': 'secret'}
    try:
        TypeAdapter(model).validate_python(base, from_attributes=True)
        return base
    except ValidationError:
        # try empty if all optional
        try:
            TypeAdapter(model).validate_python({}, from_attributes=True)
            return {}
        except ValidationError:
            print('WARN no valid body for', model.__name__, base, file=sys.stderr)
            return base

def path_param_default(field):
    tp = unwrap_optional(field_annotation(field))
    if tp is int:
        return '1'
    if getattr(tp, '__name__', '') == 'UUID':
        return '12345678-1234-5678-1234-567812345678'
    name = field.alias or field.name
    if 'ledger' in name:
        return 'L1'
    if name == 'token':
        return 'tok'
    return '1'

def concrete_path(route, path_fields, target_name=None, target_value=None):
    out = getattr(route, '_bc_path', route.path)
    for f in path_fields:
        alias = f.alias or f.name
        val = target_value if alias == target_name or f.name == target_name else path_param_default(f)
        qv = quote(str(val), safe='')
        out = out.replace('{' + alias + '}', qv)
        out = out.replace('{' + f.name + '}', qv)
    return out

QUERY_CANDIDATES = [
    '', 'abc', '!!!', '0', '-1', '1', '1.5', '1e2', '99999999999999999999',
    'true', 'false', 'yes', 'maybe', 'null', 'US-1', '2026-02-30',
    '2026-01-01T12:00:00', 'x' * 101, 'x' * 201, 'x' * 501, 'x' * 1001,
    ' 1 ', '1_000', '1.0', '-0', '01', 'nan', 'inf', '-inf', 'TRUE',
    'on', 'off', '2026-13-01', '2026-01-01T25:00:00',
    '2026-01-01T12:00:00+24:00', '0000-01-01', 'x' * 65, 'x' * 66,
    'x' * 70, 'x' * 129,
]
PATH_CANDIDATES = ['abc', '1.5', '!!!', '0', '-1', '99999999999999999999', 'bad']
HEADER_CANDIDATES = ['bad', '!!!', '', 'x' * 40, '12345678-1234-5678-1234-56781234567g']

def is_list_field(field):
    tp = unwrap_optional(field_annotation(field))
    return typing.get_origin(tp) in (list, typing.List)

def valid_query_value(field):
    tp = unwrap_optional(field_annotation(field))
    v = valid_scalar(field_annotation(field), field)
    if isinstance(v, bool):
        return 'true' if v else 'false'
    return str(v)

cases = []
seen_route_method = set()
for path, r in ROUTES:
    methods = sorted(r.methods or [])
    if not methods:
        continue
    method = methods[0]
    r._bc_path = path
    key = (method, path)
    if key in seen_route_method:
        continue
    seen_route_method.add(key)

    d = r.dependant
    path_fields = list(d.path_params or [])
    query_fields = list(d.query_params or [])
    header_fields = list(d.header_params or [])
    body = valid_body_for(r)

    # path params with non-trivial validation
    for f in path_fields:
        alias = f.alias or f.name
        tp = unwrap_optional(field_annotation(f))
        if tp is str and not metadata_vals(f)['min_length'] and not metadata_vals(f)['max_length'] and not metadata_vals(f)['pattern']:
            continue
        seen_sig = set()
        for cand in PATH_CANDIDATES:
            mapping = {}
            for pf in path_fields:
                pa = pf.alias or pf.name
                mapping[pa] = cand if (pf is f) else path_param_default(pf)
            _, errs = request_params_to_args(path_fields, mapping)
            errs = clean_errors(errs)
            target_loc = ['path', alias]
            if not any(e['loc'] == target_loc for e in errs):
                continue
            sig = json.dumps([(e.get('type'), e.get('msg'), json.dumps(e.get('ctx'), sort_keys=True, ensure_ascii=False)) for e in errs], sort_keys=True, ensure_ascii=False)
            if sig in seen_sig:
                continue
            seen_sig.add(sig)
            case = {
                'method': method, 'path': concrete_path(r, path_fields, alias, cand),
                'query': [], 'headers': {}, 'expected': errs, 'kind': 'path', 'param': alias,
            }
            if body is not None:
                case['body'] = body
            cases.append(case)

    # query params
    required_query = [f for f in query_fields if f.field_info.is_required() and not is_list_field(f)]
    base_query = {}
    for rf in required_query:
        base_query[rf.alias or rf.name] = valid_query_value(rf)

    # missing required
    for f in required_query:
        alias = f.alias or f.name
        params = dict(base_query)
        params.pop(alias, None)
        qp = QueryParams(params)
        _, errs = request_params_to_args(query_fields, qp)
        errs = clean_errors(errs)
        if not any(e['loc'] == ['query', alias] and e.get('type') == 'missing' for e in errs):
            continue
        case = {
            'method': method, 'path': concrete_path(r, path_fields),
            'query': list(params.items()), 'headers': {}, 'expected': errs, 'kind': 'query', 'param': alias,
        }
        if body is not None:
            case['body'] = body
        cases.append(case)

    # invalid scalar query values
    for f in query_fields:
        alias = f.alias or f.name
        if is_list_field(f):
            continue
        seen_sig = set()
        for cand in QUERY_CANDIDATES:
            params = dict(base_query)
            params[alias] = cand
            qp = QueryParams(params)
            _, errs = request_params_to_args(query_fields, qp)
            errs = clean_errors(errs)
            if not any(e['loc'] == ['query', alias] for e in errs):
                continue
            sig = json.dumps(errs, sort_keys=True, ensure_ascii=False)
            if sig in seen_sig:
                continue
            seen_sig.add(sig)
            case = {
                'method': method, 'path': concrete_path(r, path_fields),
                'query': list(params.items()), 'headers': {}, 'expected': errs, 'kind': 'query', 'param': alias,
            }
            if body is not None:
                case['body'] = body
            cases.append(case)
            if len(seen_sig) >= 8:
                break

    # headers: missing required + invalid non-str
    required_headers = [f for f in header_fields if f.field_info.is_required()]
    base_headers = {}
    for hf in required_headers:
        tp = unwrap_optional(field_annotation(hf))
        if getattr(tp, '__name__', '') == 'UUID':
            base_headers[hf.alias or hf.name] = '12345678-1234-5678-1234-567812345678'
        else:
            base_headers[hf.alias or hf.name] = 'dev'
    for f in required_headers:
        alias = f.alias or f.name
        hs = dict(base_headers)
        hs.pop(alias, None)
        _, errs = request_params_to_args(header_fields, Headers(hs))
        errs = clean_errors(errs)
        if not any(e['loc'] == ['header', alias] and e.get('type') == 'missing' for e in errs):
            continue
        case = {
            'method': method, 'path': concrete_path(r, path_fields),
            'query': [], 'headers': hs, 'expected': errs, 'kind': 'header', 'param': alias,
        }
        if body is not None:
            case['body'] = body
        cases.append(case)
    for f in header_fields:
        alias = f.alias or f.name
        tp = unwrap_optional(field_annotation(f))
        if tp is str or tp is type(None):
            continue
        seen_sig = set()
        for cand in HEADER_CANDIDATES:
            hs = dict(base_headers)
            hs[alias] = cand
            _, errs = request_params_to_args(header_fields, Headers(hs))
            errs = clean_errors(errs)
            if not any(e['loc'] == ['header', alias] for e in errs):
                continue
            sig = json.dumps(errs, sort_keys=True, ensure_ascii=False)
            if sig in seen_sig:
                continue
            seen_sig.add(sig)
            case = {
                'method': method, 'path': concrete_path(r, path_fields),
                'query': [], 'headers': hs, 'expected': errs, 'kind': 'header', 'param': alias,
            }
            if body is not None:
                case['body'] = body
            cases.append(case)

print('param cases', len(cases))
from collections import Counter
print(Counter(c['kind'] for c in cases))
print(Counter(c['param'] for c in cases).most_common(20))
with open(os.path.join(OUT_DIR, 'upstream-param-golden.json'), 'w', encoding='utf-8') as f:
    json.dump(cases, f, ensure_ascii=False, indent=2)
