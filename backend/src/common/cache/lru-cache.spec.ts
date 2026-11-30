import { LruCache } from './lru-cache';

describe('LruCache', () => {
  it('evicts the least recently read entry at capacity', () => {
    const cache = new LruCache<string, number>(2);
    cache.set('first', 1);
    cache.set('second', 2);
    expect(cache.get('first')).toBe(1);
    cache.set('third', 3);
    expect(cache.size).toBe(2);
    expect(cache.get('second')).toBeUndefined();
    expect(cache.get('first')).toBe(1);
    expect(cache.get('third')).toBe(3);
  });

  it('refreshes overwritten entries and caches null values', () => {
    const cache = new LruCache<string, number | null>(2);
    cache.set('first', 1);
    cache.set('second', 2);
    cache.set('first', null);
    expect(cache.size).toBe(2);
    cache.set('third', 3);
    expect(cache.size).toBe(2);
    expect(cache.get('first')).toBeNull();
    expect(cache.get('second')).toBeUndefined();
  });

  it('supports a capacity of one', () => {
    const cache = new LruCache<string, string>(1);
    cache.set('first', 'old');
    cache.set('second', 'new');
    expect(cache.size).toBe(1);
    expect(cache.get('first')).toBeUndefined();
    expect(cache.get('second')).toBe('new');
  });

  it.each([0, -1, 1.5, NaN, Infinity])('validates capacity %s', (capacity) => {
    expect(() => new LruCache(capacity)).toThrow('positive integer');
  });
});
