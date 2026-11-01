const DIACRITICS_RE = /[\u0300-\u036f]/g;
const CAMEL_BOUNDARY_RE = /([\p{Ll}\p{Nd}])([\p{Lu}])/gu;
const ACRONYM_BOUNDARY_RE = /([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu;
const TOKEN_SEPARATOR_RE = /[^\p{L}\p{N}]+/gu;

export function normalizeForSearch(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(DIACRITICS_RE, '')
    .replace(ACRONYM_BOUNDARY_RE, '$1 $2')
    .replace(CAMEL_BOUNDARY_RE, '$1 $2')
    .toLowerCase();
}

export function tokenizeForSearch(value) {
  const normalized = normalizeForSearch(value)
    .replace(/[’']/g, '')
    .replace(TOKEN_SEPARATOR_RE, ' ')
    .trim();

  if (!normalized) return [];
  return [...new Set(normalized.split(/\s+/).filter(Boolean))];
}

export function searchTokens(query) {
  return tokenizeForSearch(query);
}

export function fileSearchTokens(file) {
  return tokenizeForSearch(`${file?.path || ''} ${file?.label || ''}`);
}

function compactForSearch(value) {
  return tokenizeForSearch(value).join('');
}

function canUseCompactPathFallback(compactQuery) {
  return compactQuery.length >= 8;
}

function matchesToken(candidateToken, queryToken) {
  return candidateToken === queryToken || candidateToken.startsWith(queryToken);
}

export function matchesSearch(file, query) {
  const queryTokens = searchTokens(query);
  if (!queryTokens.length) return true;

  const candidateTokens = fileSearchTokens(file);
  const tokenMatch = queryTokens.every((queryToken) => (
    candidateTokens.some((candidateToken) => matchesToken(candidateToken, queryToken))
  ));
  if (tokenMatch) return true;

  const compactQuery = compactForSearch(query);
  return canUseCompactPathFallback(compactQuery) &&
    compactForSearch(`${file?.path || ''} ${file?.label || ''}`).includes(compactQuery);
}
