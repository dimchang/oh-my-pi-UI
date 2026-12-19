import { describe, it, expect } from 'vitest';
import {
  resolveInputEnterAction,
  normalizeLineBreaks,
  htmlToPlainMultiline,
  shouldHandleAsImagePaste,
  resolvePastedText,
} from './InputBox';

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

describe('多行粘贴规整（normalizeLineBreaks / htmlToPlainMultiline / resolvePastedText）', () => {
  it('将 CRLF、CR 及 Word/PDF/Excel 软换行符（VT/LS/PS/NEL/FF）统一规整为 \\n', () => {
    expect(normalizeLineBreaks('姓名\t年龄\r\n张三\t28\r李四\t32')).toBe('姓名\t年龄\n张三\t28\n李四\t32');
    expect(normalizeLineBreaks('第一行\u000b第二行\u2028第三行\u2029第四行\u0085第五行')).toBe(
      '第一行\n第二行\n第三行\n第四行\n第五行',
    );
  });

  it('从 HTML 表格准确还原制表符与换行，不产生多余空行', () => {
    const html = `<!--StartFragment--><table>
      <thead><tr><th>姓名</th><th>年龄</th><th>城市</th></tr></thead>
      <tbody>
        <tr><td><p>张三</p></td><td><p>28</p></td><td><p>北京</p></td></tr>
        <tr><td>李四</td><td>32</td><td>上海</td></tr>
      </tbody>
    </table><!--EndFragment-->`;
    expect(htmlToPlainMultiline(html)).toBe('姓名\t年龄\t城市\n张三\t28\t北京\n李四\t32\t上海');
  });

  it('纯文本被压成单行但 HTML 含换行/表格时，自动从 HTML 恢复多行并要求手动插入', () => {
    const plain = '姓名 年龄 城市 张三 28 北京 李四 32 上海';
    const html = '<table><tr><td>姓名</td><td>年龄</td><td>城市</td></tr><tr><td>张三</td><td>28</td><td>北京</td></tr><tr><td>李四</td><td>32</td><td>上海</td></tr></table>';
    const res = resolvePastedText(plain, html);
    expect(res.needsManualInsert).toBe(true);
    expect(res.text).toBe('姓名\t年龄\t城市\n张三\t28\t北京\n李四\t32\t上海');
  });

  it('纯文本含软换行符（\\u000b / \\u2028）时规范化为 \\n 并手动插入', () => {
    const res = resolvePastedText('姓名\t年龄\t城市\u000b张三\t28\t北京\u000b李四\t32\t上海', '');
    expect(res.needsManualInsert).toBe(true);
    expect(res.text).toBe('姓名\t年龄\t城市\n张三\t28\t北京\n李四\t32\t上海');
  });

  it('常规 \\r\\n 或 \\n 多行纯文本不拦截原生粘贴', () => {
    const res = resolvePastedText('姓名\t年龄\t城市\r\n张三\t28\t北京\r\n李四\t32\t上海', '');
    expect(res.needsManualInsert).toBe(false);
    expect(res.text).toBe('姓名\t年龄\t城市\n张三\t28\t北京\n李四\t32\t上海');
  });

  it('Excel/WPS 同时写入图片和文本时按文本粘贴，纯截图仍按图片附件处理', () => {
    expect(shouldHandleAsImagePaste(true, '')).toBe(true);
    expect(shouldHandleAsImagePaste(true, '   ')).toBe(true);
    expect(shouldHandleAsImagePaste(true, '姓名\t年龄\t城市\n张三\t28\t北京')).toBe(false);
    expect(shouldHandleAsImagePaste(false, '')).toBe(false);
  });
});
