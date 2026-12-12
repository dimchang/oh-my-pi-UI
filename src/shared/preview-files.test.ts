import { describe, expect, it } from 'vitest';
import { classifyPreviewKind, isPreviewable, previewFileExt, previewFileName } from './preview-files';
import { fileUrlDir, withBase } from '../renderer/components/PreviewPanel';
import { parsePositiveIntInput } from '../renderer/components/ModelLimitsModal';

describe('preview-files shared classification', () => {
  it('classifies html, markdown, images, code/text (including .js/.sql/.env/.gitignore), and rejects binaries', () => {
    expect(classifyPreviewKind('index.html')).toEqual({ kind: 'html', ext: '.html' });
    expect(classifyPreviewKind('README.MD')).toEqual({ kind: 'markdown', ext: '.md' });
    expect(classifyPreviewKind('a/b/logo.png')).toEqual({ kind: 'image', mime: 'image/png', ext: '.png' });
    expect(classifyPreviewKind('icon.svg')).toEqual({ kind: 'image', mime: 'image/svg+xml', ext: '.svg' });
    expect(classifyPreviewKind('src/app.js')).toEqual({ kind: 'text', ext: '.js' });
    expect(classifyPreviewKind('schema.sql')).toEqual({ kind: 'text', ext: '.sql' });
    expect(classifyPreviewKind('.gitignore')).toEqual({ kind: 'text', ext: '.gitignore' });
    expect(classifyPreviewKind('.env')).toEqual({ kind: 'text', ext: '.env' });
    expect(classifyPreviewKind('archive.zip')).toEqual({ kind: 'binary', ext: '.zip' });
    expect(classifyPreviewKind('Makefile')).toEqual({ kind: 'binary', ext: '' });

    expect(isPreviewable('src/app.js')).toBe(true);
    expect(isPreviewable('archive.zip')).toBe(false);
    expect(isPreviewable('')).toBe(false);
    expect(previewFileName('C:\\repo\\demo\\page.html')).toBe('page.html');
    expect(previewFileExt('C:\\repo\\.env')).toBe('.env');
  });

  it('encodes special characters in fileUrlDir and avoids $ replacement hazards in withBase', () => {
    expect(fileUrlDir('C:\\My Projects\\C# 100%\\$test\\index.html')).toBe(
      'file:///C:/My%20Projects/C%23%20100%25/%24test/',
    );
    const html = '<html><head><title>Hi</title></head><body>ok</body></html>';
    const injected = withBase(html, 'D:\\a$&b\\index.html');
    expect(injected).toContain('<base href="file:///D:/a%24%26b/">');
    expect(injected).toContain('<title>Hi</title>');
  });
});

describe('ModelLimitsModal parsePositiveIntInput', () => {
  it('accepts empty or positive integers with separators, rejects invalid formats', () => {
    expect(parsePositiveIntInput('')).toBeUndefined();
    expect(parsePositiveIntInput('   ')).toBeUndefined();
    expect(parsePositiveIntInput('200_000')).toBe(200000);
    expect(parsePositiveIntInput('64,000')).toBe(64000);
    expect(Number.isNaN(parsePositiveIntInput('0'))).toBe(true);
    expect(Number.isNaN(parsePositiveIntInput('-100'))).toBe(true);
    expect(Number.isNaN(parsePositiveIntInput('12.5'))).toBe(true);
    expect(Number.isNaN(parsePositiveIntInput('1e5'))).toBe(true);
    expect(Number.isNaN(parsePositiveIntInput('abc'))).toBe(true);
  });
});
