import { buildHierarchy } from '@/helpers/server/trace';

describe('buildHierarchy', () => {
  it('returns null for an empty array', () => {
    expect(buildHierarchy([])).toBeNull();
  });

  it('returns a single root span with no children', () => {
    const data = [{ SpanId: 'root', ParentSpanId: '', name: 'root-span' }];
    const result = buildHierarchy(data) as any;
    expect(result).not.toBeNull();
    expect(result.SpanId).toBe('root');
    expect(result.children).toHaveLength(0);
  });

  it('links a span exported twice only once', () => {
    const data = [
      { SpanId: 'root', ParentSpanId: '', TraceId: 't1' },
      { SpanId: 'child', ParentSpanId: 'root', TraceId: 't1', copy: 1 },
      { SpanId: 'child', ParentSpanId: 'root', TraceId: 't1', copy: 2 },
      { SpanId: 'grandchild', ParentSpanId: 'child', TraceId: 't1' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('root');
    expect(result.children).toHaveLength(1);
    expect(result.children[0].copy).toBe(1);
    expect(result.children[0].children.map((c: any) => c.SpanId)).toEqual(['grandchild']);
  });

  it('does not make a duplicated root its own child', () => {
    const data = [
      { SpanId: 'root', ParentSpanId: '', TraceId: 't1' },
      { SpanId: 'root', ParentSpanId: '', TraceId: 't1' },
      { SpanId: 'child', ParentSpanId: 'root', TraceId: 't1' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('root');
    expect(result.children.map((c: any) => c.SpanId)).toEqual(['child']);
    expect(result.children).not.toContain(result);
    // A cycle would make this throw.
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it('builds a parent-child hierarchy', () => {
    const data = [
      { SpanId: 'root', ParentSpanId: '' },
      { SpanId: 'child1', ParentSpanId: 'root' },
      { SpanId: 'child2', ParentSpanId: 'root' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('root');
    expect(result.children).toHaveLength(2);
    const childIds = result.children.map((c: any) => c.SpanId);
    expect(childIds).toContain('child1');
    expect(childIds).toContain('child2');
  });

  it('builds a multi-level hierarchy', () => {
    const data = [
      { SpanId: 'root', ParentSpanId: '' },
      { SpanId: 'child', ParentSpanId: 'root' },
      { SpanId: 'grandchild', ParentSpanId: 'child' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('root');
    expect(result.children[0].SpanId).toBe('child');
    expect(result.children[0].children[0].SpanId).toBe('grandchild');
  });

  it('preserves span properties in the hierarchy', () => {
    const data = [
      { SpanId: 'root', ParentSpanId: '', Duration: 100, ServiceName: 'api' },
      { SpanId: 'child', ParentSpanId: 'root', Duration: 50, ServiceName: 'db' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.Duration).toBe(100);
    expect(result.children[0].Duration).toBe(50);
  });

  it('handles spans with unknown parents gracefully', () => {
    const data = [
      { SpanId: 'root', ParentSpanId: '' },
      { SpanId: 'orphan', ParentSpanId: 'nonexistent-parent' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('root');
    expect(result.children).toHaveLength(0);
  });

  it('identifies root by empty ParentSpanId', () => {
    const data = [
      { SpanId: 'child', ParentSpanId: 'root' },
      { SpanId: 'root', ParentSpanId: '' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('root');
  });

  it('promotes orphan tops when the true root is missing', () => {
    const data = [
      { SpanId: 'a', ParentSpanId: 'missing', Timestamp: '2026-01-01T00:00:02.000Z' },
      { SpanId: 'b', ParentSpanId: 'missing', Timestamp: '2026-01-01T00:00:01.000Z' },
      { SpanId: 'c', ParentSpanId: 'a', Timestamp: '2026-01-01T00:00:03.000Z' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('b');
    expect(result.children.map((child: any) => child.SpanId)).toEqual(['a']);
    expect(result.children[0].children.map((child: any) => child.SpanId)).toEqual(['c']);
  });

  it('treats all-zero parent ids as roots', () => {
    const data = [
      { SpanId: 'root', ParentSpanId: '0000000000000000' },
      { SpanId: 'child', ParentSpanId: 'root' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('root');
    expect(result.children).toHaveLength(1);
  });

  it('returns null when every item is missing a SpanId', () => {
    const data = [{ ParentSpanId: '' }, { ParentSpanId: 'root' }];
    expect(buildHierarchy(data)).toBeNull();
  });

  it('skips items missing a SpanId while still building the hierarchy for valid items', () => {
    const data = [
      { SpanId: 'root', ParentSpanId: '' },
      { ParentSpanId: 'root' },
    ];
    const result = buildHierarchy(data) as any;
    expect(result.SpanId).toBe('root');
    expect(result.children).toHaveLength(0);
  });

  it('returns null when every span forms a cycle with no root or orphan top', () => {
    const data = [
      { SpanId: 'a', ParentSpanId: 'b' },
      { SpanId: 'b', ParentSpanId: 'a' },
    ];
    expect(buildHierarchy(data)).toBeNull();
  });
});
