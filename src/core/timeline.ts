import { agentEvent, type Agent } from './agents';
import { arr, entries, obj, str, type Entry, type Turn } from './history';
import type { Notice, Params } from './rpc';
import { displayMessage } from './resources';
import { asyncInput, answeredIds, readAnswers, type AsyncInput } from './interactions';
import { itemImages, type ImagePart } from './media';

export type RowKind =
  | 'user'
  | 'assistant'
  | 'commentary'
  | 'plan'
  | 'thought'
  | 'command'
  | 'changes'
  | 'tool'
  | 'note'
  | 'error';
export type Row = {
  key: string;
  turnId: string;
  kind: RowKind;
  text: string;
  label?: string;
  summary?: string;
  standalone?: boolean;
  status?: string;
  live?: boolean;
  confirmed?: boolean;
  input?: AsyncInput;
  answered?: string[];
  agents?: Agent[];
  clientId?: string;
  images?: ImagePart[];
};
const tail = (value: string) =>
  value.length > 48000 ? '… 已省略较早的输出\n' + value.slice(-46000) : value;
const keyOf = (turnId: string, itemId: string) => turnId + '/' + itemId;
const toolLabels: Record<string, string> = {
  webSearch: '搜索网页',
  imageView: '查看图片',
  imageGeneration: '生成图片',
  mcpToolCall: '调用工具',
  dynamicToolCall: '调用工具',
  functionCallOutput: '工具结果',
  sleep: '等待',
  enteredReviewMode: '开始审查',
  exitedReviewMode: '审查完成',
  contextCompaction: '已压缩上下文',
};
const deltaKinds: Record<string, RowKind> = {
  'item/agentMessage/delta': 'assistant',
  'item/plan/delta': 'plan',
  'item/reasoning/summaryTextDelta': 'thought',
  'item/commandExecution/outputDelta': 'command',
  'item/fileChange/outputDelta': 'changes',
};

export function userText(content: unknown, images = true) {
  const parts = arr(content).map(obj);
  const text = parts.map((p) => displayMessage(str(p.text))).join('\n');
  return parts
    .map((part) => {
      switch (part.type) {
        case 'text': {
          const replies = readAnswers(str(part.text));
          return replies
            ? replies.map((a) => a.question + '\n' + a.answer).join('\n\n')
            : displayMessage(str(part.text));
        }
        case 'image':
        case 'localImage':
          return images ? '〔图片〕' : '';
        case 'skill':
          return text.includes('$' + str(part.name)) ? '' : '$' + str(part.name);
        case 'mention':
          return text.includes('@' + str(part.name)) ? '' : '@' + str(part.name);
        default:
          return str(part.text);
      }
    })
    .filter(Boolean)
    .join('\n');
}

function commandSummary(item: Params) {
  const action = obj(arr(item.commandActions).at(-1));
  const path = str(action.path);
  switch (action.type) {
    case 'read':
      return '读取 ' + (str(action.name) || path.split('/').at(-1) || '文件');
    case 'listFiles':
      return '浏览 ' + (path.split('/').at(-1) || '目录');
    case 'search':
      return '搜索 ' + (str(action.query) || path.split('/').at(-1) || '文件');
    default: {
      const command = str(item.command).replace(
        /^(?:\/\S*\/)?(?:zsh|bash|sh) -[a-z]*c\s+(['"])([\s\S]*)\1$/,
        '$2',
      );
      return command ? '运行 ' + command : undefined;
    }
  }
}

function rowFrom(entry: Entry, live = false): Row | undefined {
  const { turnId, item } = entry;
  const id = str(item.id);
  if (!id || !turnId) return;
  const base = { key: keyOf(turnId, id), turnId, live, status: str(item.status) };
  const type = str(item.type);
  switch (type) {
    case 'userMessage':
      return {
        ...base,
        kind: 'user',
        live: false,
        text: userText(item.content, false),
        answered: answeredIds(item.content),
        images: itemImages(item),
        clientId: str(item.clientId),
      };
    case 'agentMessage':
      return {
        ...base,
        kind: item.phase === 'commentary' ? 'commentary' : 'assistant',
        input: asyncInput(turnId, item),
        text: str(item.text),
      };
    case 'plan':
      return {
        ...base,
        kind: 'plan',
        text: str(item.text),
        confirmed: !live && !!str(item.text).trim(),
      };
    case 'reasoning': {
      // Only display user-facing summaries the server has published.
      const text = arr(item.summary).map(str).join('\n\n');
      return text || live ? { ...base, kind: 'thought', label: '思考摘要', text } : undefined;
    }
    case 'collabAgentToolCall':
    case 'collabToolCall':
    case 'subAgentActivity': {
      const { agents, label } = agentEvent(item);
      return {
        ...base,
        kind: 'tool',
        standalone: true,
        label,
        agents,
        text: tail(str(item.prompt) || str(obj(item.error).message) || str(item.output)),
      };
    }
    case 'commandExecution':
      return {
        ...base,
        kind: 'command',
        label: str(item.command) || '运行命令',
        summary: commandSummary(item),
        text: tail(str(item.aggregatedOutput)),
      };
    case 'fileChange': {
      const changes = arr(item.changes).map(obj);
      return {
        ...base,
        kind: 'changes',
        summary:
          changes.length === 1
            ? '修改 ' + str(changes[0]?.path).split('/').at(-1)
            : '修改 ' + changes.length + ' 个文件',
        label: changes.length === 1 ? str(changes[0]?.path) : '修改文件 · ' + changes.length,
        text: tail(changes.map((c) => str(c.path) + '\n' + str(c.diff)).join('\n\n')),
      };
    }
    default: {
      if (!Object.hasOwn(toolLabels, type)) return;
      const label = [
        toolLabels[type],
        str(item.tool) || str(item.query) || str(item.path) || str(item.name),
      ]
        .filter(Boolean)
        .join(' · ');
      const details = type === 'dynamicToolCall' ? item.contentItems : obj(item.result).content;
      const text =
        str(item.review) ||
        str(obj(item.error).message) ||
        str(item.output) ||
        arr(details)
          .map(obj)
          .filter((part) => ['text', 'inputText'].includes(str(part.type)))
          .map((part) => str(part.text))
          .join('\n') ||
        str(item.prompt);
      return {
        ...base,
        kind: 'tool',
        standalone: [
          'enteredReviewMode',
          'exitedReviewMode',
          'contextCompaction',
          'imageGeneration',
        ].includes(type),
        status:
          item.success === false || item.error || obj(item.result).isError === true
            ? 'failed'
            : base.status,
        label,
        text: tail(text || str(obj(item.failure).message)),
        images: itemImages(item),
      };
    }
  }
}

// Rows are immutable and shared with the previous FlatList/FlashList snapshot.
// Delta packets accumulate outside React. A flush copies the row array once.
export class Timeline {
  rows: Row[] = [];
  private index = new Map<string, number>();
  private deltas = new Map<string, { turnId: string; kind: RowKind; parts: string[] }>();
  private completed = new Set<string>();

  private reindex() {
    this.index.clear();
    this.rows.forEach((row, i) => this.index.set(row.key, i));
  }

  private put(row: Row) {
    const i = this.index.get(row.key);
    if (i === undefined) {
      this.index.set(row.key, this.rows.length);
      this.rows.push(row);
    } else {
      const prev = this.rows[i]!;
      this.rows[i] = {
        ...row,
        text: row.text || prev.text,
        label: row.label || prev.label,
        agents: row.agents && !row.agents.length ? prev.agents : row.agents,
        images: row.images?.length ? row.images : prev.images,
      };
    }
  }

  load(items: Entry[], mode: 'replace' | 'prepend' | 'merge') {
    this.flush();
    if (mode === 'replace') {
      this.rows = [];
      this.index.clear();
      this.completed.clear();
    } else this.rows = this.rows.slice();
    const prefix: Row[] = [];
    for (const entry of items) {
      const row = rowFrom(entry);
      if (!row) continue;
      if (mode === 'prepend') {
        if (!this.index.has(row.key)) {
          prefix.push(row);
          this.index.set(row.key, -1);
        }
      } else this.put(row);
    }
    if (prefix.length) {
      this.rows = prefix.concat(this.rows);
      this.reindex();
    }
  }

  // Reconcile the newest page against any older pages the reader already
  // loaded. If the gap exceeds a page, start a contiguous window with its
  // own cursor instead of silently stitching two unrelated ranges together.
  reconcile(items: Entry[], paged: boolean) {
    let overlap: number | undefined;
    if (paged) {
      for (const entry of items) {
        const first = rowFrom(entry);
        if (!first) continue;
        overlap = this.index.get(first.key);
        break;
      }
    }
    if (overlap === undefined) {
      this.load(items, 'replace');
      return false;
    }
    this.flush();
    this.rows = this.rows.slice(0, overlap);
    this.reindex();
    this.load(items, 'merge');
    return true;
  }

  delta({ method, params }: Notice) {
    if (!Object.hasOwn(deltaKinds, method)) return false;
    const kind = deltaKinds[method];
    const turnId = str(params.turnId),
      itemId = str(params.itemId),
      part = str(params.delta);
    if (!kind || !turnId || !itemId || !part) return false;
    const key = keyOf(turnId, itemId);
    if (this.completed.has(key)) return false;
    const buffer = this.deltas.get(key) ?? { kind, turnId, parts: [] };
    buffer.parts.push(part);
    this.deltas.set(key, buffer);
    return true;
  }

  flush() {
    if (!this.deltas.size) return false;
    this.rows = this.rows.slice();
    for (const [key, { turnId, kind, parts }] of this.deltas) {
      const old = this.rows[this.index.get(key) ?? -1];
      const text = (old?.text || '') + parts.join('');
      this.put({
        turnId,
        kind,
        key,
        ...old,
        live: true,
        text: kind === 'command' || kind === 'changes' ? tail(text) : text,
      });
    }
    this.deltas.clear();
    return true;
  }

  item(turnId: string, item: Params, done: boolean) {
    const row = rowFrom({ turnId, item }, !done);
    const key = keyOf(turnId, str(item.id));
    if (!done && this.completed.has(key)) return;
    if (done) this.completed.add(key);
    if (!this.flush()) this.rows = this.rows.slice();
    if (row) this.put(row);
    else if (done && this.index.has(key))
      this.put({ ...this.rows[this.index.get(key)!]!, live: false });
  }

  freeze() {
    this.flush();
    this.rows = this.rows.map((row) => (row.live ? { ...row, live: false } : row));
  }

  finish(turn: Turn) {
    if (!this.flush()) this.rows = this.rows.slice();
    for (const entry of entries(turn)) {
      const row = rowFrom(entry);
      const itemId = str(entry.item.id);
      if (itemId) this.completed.add(keyOf(entry.turnId, itemId));
      if (row) this.put(row);
    }
    this.rows = this.rows.map((row) => {
      if (row.turnId !== turn.id || !row.live) return row;
      this.completed.add(row.key);
      return { ...row, live: false };
    });
    if (turn.status === 'failed' || turn.status === 'interrupted') {
      this.put({
        key: keyOf(turn.id, '$state'),
        turnId: turn.id,
        kind: turn.status === 'failed' ? 'error' : 'note',
        text: turn.status === 'failed' ? turn.error?.message || '这一轮未完成。' : '已停止',
      });
    }
  }
}
