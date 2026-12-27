/**
 * 轻量 Prometheus 内存指标（对齐上游 src/metrics.py 的 InMemoryMetrics）。
 *
 * 支持无标签 counter/gauge（inc / set_gauge）与带标签 counter/gauge（inc_labeled /
 * set_gauge_labeled）；/metrics 输出与上游 render_prometheus 逐字节一致：
 * counter → gauge → 带标签 counter → 带标签 gauge，各自按名字排序，值为 Python float
 * 的字符串形式（如 `623.0`，见 py-repr.ts）。
 */
import { pythonFloatStr } from './py-repr';

export { pythonFloatStr } from './py-repr';

type LabelKey = Array<[string, string]>;

type LabeledStore = Map<string, Map<string, { labels: LabelKey; value: number }>>;

const counters = new Map<string, number>();
const gauges = new Map<string, number>();
const labeledCounters: LabeledStore = new Map();
const labeledGauges: LabeledStore = new Map();

export function incMetric(name: string, value: number = 1): void {
  counters.set(name, (counters.get(name) ?? 0) + value);
}

export function setGauge(name: string, value: number): void {
  gauges.set(name, value);
}

function labelBucket(store: LabeledStore, name: string, labels: Record<string, string>) {
  const labelKey: LabelKey = Object.keys(labels)
    .sort()
    .map((k) => [k, String(labels[k])]);
  const key = JSON.stringify(labelKey);
  let bucket = store.get(name);
  if (!bucket) {
    bucket = new Map();
    store.set(name, bucket);
  }
  return { bucket, key, labelKey };
}

export function incLabeledMetric(
  name: string,
  labels: Record<string, string>,
  value: number = 1,
): void {
  const { bucket, key, labelKey } = labelBucket(labeledCounters, name, labels);
  const existing = bucket.get(key);
  if (existing) existing.value += value;
  else bucket.set(key, { labels: labelKey, value });
}

export function setGaugeLabeledMetric(
  name: string,
  labels: Record<string, string>,
  value: number,
): void {
  const { bucket, key, labelKey } = labelBucket(labeledGauges, name, labels);
  bucket.set(key, { labels: labelKey, value });
}

function formatLabels(labels: LabelKey): string {
  if (labels.length === 0) return '';
  return `{${labels.map(([k, v]) => `${k}="${v}"`).join(',')}}`;
}

/** `sorted(dict.items())`：先比键（标签名），再比值。 */
function compareLabelKeys(a: LabelKey, b: LabelKey): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < 2; j += 1) {
      if (a[i][j] !== b[i][j]) return a[i][j] < b[i][j] ? -1 : 1;
    }
  }
  return a.length - b.length;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function renderLabeled(store: LabeledStore, type: 'counter' | 'gauge', lines: string[]): void {
  for (const name of [...store.keys()].sort(compareNames)) {
    lines.push(`# TYPE ${name} ${type}`);
    for (const entry of [...store.get(name)!.values()].sort((a, b) => compareLabelKeys(a.labels, b.labels))) {
      lines.push(`${name}${formatLabels(entry.labels)} ${pythonFloatStr(entry.value)}`);
    }
  }
}

export function renderPrometheusMetrics(): string {
  const lines: string[] = [];
  for (const name of [...counters.keys()].sort(compareNames)) {
    lines.push(`# TYPE ${name} counter`);
    lines.push(`${name} ${pythonFloatStr(counters.get(name)!)}`);
  }
  for (const name of [...gauges.keys()].sort(compareNames)) {
    lines.push(`# TYPE ${name} gauge`);
    lines.push(`${name} ${pythonFloatStr(gauges.get(name)!)}`);
  }
  renderLabeled(labeledCounters, 'counter', lines);
  renderLabeled(labeledGauges, 'gauge', lines);
  return `${lines.join('\n')}\n`;
}

/** 仅测试用：清空全部指标。 */
export function resetMetricsForTests(): void {
  counters.clear();
  gauges.clear();
  labeledCounters.clear();
  labeledGauges.clear();
}
