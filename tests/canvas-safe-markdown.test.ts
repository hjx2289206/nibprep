import { describe, expect, it } from 'vitest';
import { isAllowedLink, renderSafeMarkdown } from '../web/src/components/ai/safeMarkdown';

describe('Chat safe Markdown rendering', () => {
  it('renders basic Markdown without raw HTML injection', () => {
    const html = renderSafeMarkdown('**重点**\n\n<script>alert(1)</script>\n\n- 第一项\n- 第二项');
    expect(html).toContain('<strong>重点</strong>');
    expect(html).toContain('<li>第一项</li>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('never renders Markdown images or tracking pixels', () => {
    const html = renderSafeMarkdown('![tracking pixel](https://evil.example/pixel.png)');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('tracking pixel');
  });

  it('only allows http(s), mailto and same-origin relative links', () => {
    expect(isAllowedLink('https://example.com/a')).toBe(true);
    expect(isAllowedLink('http://example.com/a')).toBe(true);
    expect(isAllowedLink('mailto:teacher@example.com')).toBe(true);
    expect(isAllowedLink('/practice?item=q1')).toBe(true);
    expect(isAllowedLink('javascript:alert(1)')).toBe(false);
    expect(isAllowedLink('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isAllowedLink('//evil.example/path')).toBe(false);
  });

  it('strips unsafe link hrefs while keeping safe links with rel protection', () => {
    const unsafe = renderSafeMarkdown('[点我](javascript:alert(1))');
    expect(unsafe).not.toContain('<a ');
    expect(unsafe).not.toContain('href="javascript');
    const safe = renderSafeMarkdown('[查看](https://example.com/guide)');
    expect(safe).toContain('href="https://example.com/guide"');
    expect(safe).toContain('rel="noopener noreferrer nofollow"');
  });
});
