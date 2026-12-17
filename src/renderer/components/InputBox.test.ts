import { describe, it, expect } from 'vitest';
import { resolveInputEnterAction } from './InputBox';

const key = (mods: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) => ({
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...mods,
});

describe('resolveInputEnterAction', () => {
  it('Shift+Enter 无论空闲还是生成中、无论默认引导还是排队，统一换行', () => {
    expect(resolveInputEnterAction(key({ shiftKey: true }), false, 'guide')).toBe('newline');
    expect(resolveInputEnterAction(key({ shiftKey: true }), false, 'queue')).toBe('newline');
    expect(resolveInputEnterAction(key({ shiftKey: true }), true, 'guide')).toBe('newline');
    expect(resolveInputEnterAction(key({ shiftKey: true }), true, 'queue')).toBe('newline');
  });

  it('Enter 无修饰键：空闲发 send，生成中按 inputBehavior 发 guide 或 queue', () => {
    expect(resolveInputEnterAction(key(), false, 'guide')).toBe('send');
    expect(resolveInputEnterAction(key(), false, 'queue')).toBe('send');
    expect(resolveInputEnterAction(key(), true, 'guide')).toBe('guide');
    expect(resolveInputEnterAction(key(), true, 'queue')).toBe('queue');
  });

  it('Ctrl+Enter（含 Cmd+Enter）：空闲发 send，生成中对 inputBehavior 自动取反', () => {
    expect(resolveInputEnterAction(key({ ctrlKey: true }), false, 'guide')).toBe('send');
    expect(resolveInputEnterAction(key({ ctrlKey: true }), false, 'queue')).toBe('send');
    expect(resolveInputEnterAction(key({ ctrlKey: true }), true, 'guide')).toBe('queue');
    expect(resolveInputEnterAction(key({ ctrlKey: true }), true, 'queue')).toBe('guide');
    expect(resolveInputEnterAction(key({ metaKey: true }), true, 'guide')).toBe('queue');
    expect(resolveInputEnterAction(key({ metaKey: true }), true, 'queue')).toBe('guide');
  });

  it('其它组合修饰键（如 Alt+Enter / Ctrl+Shift+Enter）不误发送', () => {
    expect(resolveInputEnterAction(key({ altKey: true }), false, 'guide')).toBe('ignore');
    expect(resolveInputEnterAction(key({ ctrlKey: true, shiftKey: true }), true, 'guide')).toBe('ignore');
  });
});
