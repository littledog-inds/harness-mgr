export const DEFAULT_KNOWLEDGE_URL = 'https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/main/knowledge.json';

export const MAX_KNOWLEDGE_URL_LENGTH = 2048;

export function knowledgeHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_KNOWLEDGE_URL_LENGTH || !/^https:\/\/[^/\\]/i.test(value) || /[\s\\]/.test(value) || /[\x00-\x1f\x7f-\x9f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.href.length <= MAX_KNOWLEDGE_URL_LENGTH && url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
