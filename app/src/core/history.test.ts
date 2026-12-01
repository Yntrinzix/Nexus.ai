import { describe, expect, it } from 'vitest';
import {
  classifyTool,
  copilotTouches,
  cortexTouches,
  mergeTouches,
  normalisePath,
} from './history';

const H = '/h';

describe('normalisePath', () => {
  it('expands home and keeps absolute .md paths only', () => {
    expect(normalisePath('~/.ai/a.md', H)).toBe('/h/.ai/a.md');
    expect(normalisePath('$HOME/.ai/a.md', H)).toBe('/h/.ai/a.md');
    expect(normalisePath('rel/a.md', H)).toBe('');
    expect(normalisePath('/h/.ai/a.txt', H)).toBe('');
    expect(normalisePath('/h/.ai/../etc/a.md', H)).toBe('');
  });
});

describe('classifyTool', () => {
  it('reads direct file tools', () => {
    expect(classifyTool('write', { file_path: '/h/.ai/a.md' }, H)).toEqual([
      { path: '/h/.ai/a.md', kind: 'wrote' },
    ]);
    expect(classifyTool('edit', { path: '/h/.ai/a.md' }, H)).toEqual([
      { path: '/h/.ai/a.md', kind: 'wrote' },
    ]);
    expect(classifyTool('view', { path: '/h/.ai/a.md' }, H)).toEqual([
      { path: '/h/.ai/a.md', kind: 'read' },
    ]);
    expect(classifyTool('grep', { path: '/h/.ai/a.md' }, H)).toEqual([]);
  });

  it('treats shell paths as writes only with a write sign', () => {
    expect(classifyTool('bash', { command: 'cat ~/.ai/a.md' }, H)).toEqual([
      { path: '/h/.ai/a.md', kind: 'read' },
    ]);
    expect(classifyTool('bash', { command: 'echo x >> ~/.ai/a.md' }, H)).toEqual([
      { path: '/h/.ai/a.md', kind: 'wrote' },
    ]);
    expect(classifyTool('bash', { command: 'ls 2>&1 ~/.ai/a.md' }, H)).toEqual([
      { path: '/h/.ai/a.md', kind: 'read' },
    ]);
    expect(classifyTool('python_repl', { source: "open('/h/.ai/b.md','w')" }, H)).toEqual([
      { path: '/h/.ai/b.md', kind: 'wrote' },
    ]);
  });
});

describe('copilotTouches', () => {
  it('reads tool starts and records brain notes by name', () => {
    const text = [
      JSON.stringify({
        type: 'tool.execution_start',
        timestamp: '2026-12-01T00:00:00Z',
        data: { toolName: 'create', arguments: { path: '/h/.ai/a.md' } },
      }),
      JSON.stringify({
        type: 'tool.execution_start',
        timestamp: '2026-12-01T00:00:00Z',
        data: { toolName: 'brain-knowledge_add', arguments: { category: 'project', name: 'n-1' } },
      }),
      JSON.stringify({
        type: 'tool.execution_start',
        data: { toolName: 'brain-knowledge_add', arguments: { name: '../x' } },
      }),
      'not json',
    ].join('\n');
    expect(copilotTouches(text, H).map((t) => [t.path, t.kind])).toEqual([
      ['/h/.ai/a.md', 'wrote'],
      ['knowledge:n-1', 'wrote'],
    ]);
  });
});

describe('cortexTouches', () => {
  it('reads nested tool_use blocks and carries the last user time forward', () => {
    const text = [
      JSON.stringify({ role: 'user', user_sent_time: '2026-12-01T01:00:00Z', content: 'hi' }),
      JSON.stringify({
        role: 'assistant',
        content: [
          { type: 'tool_use', tool_use: { name: 'write', input: { file_path: '/h/.ai/a.md' } } },
        ],
      }),
    ].join('\n');
    expect(cortexTouches(text, H)).toEqual([
      { path: '/h/.ai/a.md', kind: 'wrote', at: Date.parse('2026-12-01T01:00:00Z') },
    ]);
  });
});

describe('mergeTouches', () => {
  it('keeps one entry per path, newest time, writes win', () => {
    expect(
      mergeTouches(
        [{ path: '/a.md', kind: 'wrote', at: 1 }],
        [
          { path: '/a.md', kind: 'read', at: 5 },
          { path: '/b.md', kind: 'read', at: 3 },
        ],
      ),
    ).toEqual([
      { path: '/a.md', kind: 'wrote', at: 5 },
      { path: '/b.md', kind: 'read', at: 3 },
    ]);
  });
});
