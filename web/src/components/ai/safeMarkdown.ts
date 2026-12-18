import MarkdownIt from 'markdown-it';

/**
 * Safe Markdown renderer for AI output:
 * - raw HTML is never parsed (html: false) and is escaped as text;
 * - images are rendered as alt text only (no remote image / tracking loads);
 * - links are restricted to http(s), mailto and same-origin relative paths.
 */
function isAllowedLink(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('//')) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('#')) return true;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const md = new MarkdownIt({
  html: false,
  linkify: false,
  breaks: true,
  typographer: false,
});

// Drop image tokens entirely; keep alt text as plain text.
md.renderer.rules.image = (tokens, idx) => {
  const alt = tokens[idx]?.content ?? '';
  return escapeHtml(alt);
};

interface LinkStackEnv {
  __safeLinkStack?: boolean[];
}

// Restrict links: valid links get rel/noopener + safe target, invalid links render as text.
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token.attrGet('href') ?? '';
  const allowed = isAllowedLink(href);
  const envRecord = env as LinkStackEnv;
  const stack = envRecord.__safeLinkStack ?? [];
  stack.push(allowed);
  envRecord.__safeLinkStack = stack;
  if (!allowed) {
    return '';
  }
  token.attrSet('rel', 'noopener noreferrer nofollow');
  token.attrSet('target', '_blank');
  return self.renderToken(tokens, idx, options);
};

md.renderer.rules.link_close = (tokens, idx, options, env, self) => {
  const envRecord = env as LinkStackEnv;
  const stack = envRecord.__safeLinkStack ?? [];
  const allowed = stack.pop() ?? false;
  if (!allowed) return '';
  return self.renderToken(tokens, idx, options);
};

export function renderSafeMarkdown(source: string | null | undefined): string {
  const text = String(source ?? '');
  if (!text.trim()) return '';
  try {
    return md.render(text);
  } catch {
    return `<p>${escapeHtml(text)}</p>`;
  }
}

export { isAllowedLink };
