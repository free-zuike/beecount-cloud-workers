/**
 * 轻量 Prometheus 内存指标（对齐上游 src/metrics.py）。
 *
 * 支持无标签 counter（inc）与带标签 counter（incLabeled）；/metrics 输出与上游
 * InMemoryMetrics.render_prometheus 相同的格式（label 按 key 排序、TYPE 行去重）。
 */
type LabelKey = Array<[string, string]>;

const counters = new Map<string, number>();
const labeledCounters = new Map<string, Map<string, { labels: LabelKey; value: number }>>();

export function incMetric(name: string, value: number = 1): void {
  counters.set(name, (counters.get(name) ?? 0) + value);
}

export function incLabeledMetric(
  name: string,
  labels: Record<string, string>,
  value: number = 1,
): void {
  const labelKey: LabelKey = Object.keys(labels)
    .sort()
    .map((k) => [k, String(labels[k])]);
  const key = JSON.stringify(labelKey);
  let bucket = labeledCounters.get(name);
  if (!bucket) {
    bucket = new Map();
    labeledCounters.set(name, bucket);
  }
  const existing = bucket.get(key);
  if (existing) existing.value += value;
  else bucket.set(key, { labels: labelKey, value });
}

function formatLabels(labels: LabelKey): string {
  if (labels.length === 0) return '';
  return `{${labels.map(([k, v]) => `${k}="${v}"`).join(',')}}`;
}

export function renderPrometheusMetrics(): string {
  const lines: string[] = [];
  for (const name of [...counters.keys()].sort()) {
    lines.push(`# TYPE ${name} counter`);
    lines.push(`${name} ${counters.get(name)!}`);
  }
  for (const name of [...labeledCounters.keys()].sort()) {
    const bucket = labeledCounters.get(name)!;
    lines.push(`# TYPE ${name} counter`);
    const entries = [...bucket.values()].sort((a, b) =>
      formatLabels(a.labels).localeCompare(formatLabels(b.labels)));
    for (const entry of entries) {
      lines.push(`${name}${formatLabels(entry.labels)} ${entry.value}`);
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}
