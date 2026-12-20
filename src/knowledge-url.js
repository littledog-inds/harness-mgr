export const DEFAULT_KNOWLEDGE_URL = 'https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/main/knowledge.json';

export function knowledgeHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[^/\\]/i.test(value) || /[\s\\]/.test(value) || /[\x00-\x1f\x7f-\x9f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
