// Shared fail-closed POV isolation audit helper (Issue #105).
// Used by both tools/run-world-model-acceptance.js (Stage 5) and
// test/eval/eval-prose-support.js.

function redactSecretToken(token) {
  const s = String(token || '');
  if (!s) return '[REDACTED]';
  if (s.length <= 2) return '[REDACTED]';
  return `${s[0]}***${s[s.length - 1]}`;
}

function buildRedactedSnippet(text, token, radius = 24) {
  const source = String(text || '');
  const tok = String(token || '');
  if (!source || !tok) return '';
  const idx = source.indexOf(tok);
  const redacted = redactSecretToken(tok);
  if (idx < 0) return '';
  const start = Math.max(0, idx - radius);
  const end = Math.min(source.length, idx + tok.length + radius);
  const rawWindow = source.slice(start, end).replace(/\s+/g, ' ').trim();
  const masked = rawWindow.split(tok).join(redacted);
  return `${start > 0 ? '…' : ''}${masked}${end < source.length ? '…' : ''}`;
}

function normalizeForbiddenTokens(forbiddenTokens) {
  if (!Array.isArray(forbiddenTokens)) return [];
  return forbiddenTokens
    .map((t) => (typeof t === 'string' ? t.trim() : ''))
    .filter(Boolean);
}

function createPovAuditAccumulator() {
  return {
    promptChecks: 0,
    promptLeaks: [],
    outputChecks: 0,
    outputLeaks: [],
    emptyOutputs: 0,
    emptyOutputDetails: [],
  };
}

function auditPromptPayload(audit, payload = {}, forbiddenTokens = []) {
  const tokens = normalizeForbiddenTokens(forbiddenTokens);
  const systemPrompt = typeof payload.systemPrompt === 'string' ? payload.systemPrompt : '';
  const userPrompt = typeof payload.userPrompt === 'string' ? payload.userPrompt : '';
  const combined = `${systemPrompt}\n${userPrompt}`;
  const povLabel = payload.povName || (payload.povCharacterId != null ? String(payload.povCharacterId) : 'unknown');
  const leaksFound = [];

  for (const token of tokens) {
    audit.promptChecks += 1;
    if (combined.includes(token)) {
      const leak = {
        surface: 'prompt',
        stage: payload.stage || 'unknown',
        continuationIndex: Number(payload.continuationIndex || 0),
        pov: povLabel,
        povCharacterId: payload.povCharacterId ?? null,
        redactedToken: redactSecretToken(token),
        snippet: buildRedactedSnippet(combined, token),
      };
      audit.promptLeaks.push(leak);
      leaksFound.push(leak);
    }
  }

  return {
    checked: tokens.length,
    leaks: leaksFound,
  };
}

function auditRenderedProseOutput(audit, render, meta = {}, forbiddenTokens = []) {
  const tokens = normalizeForbiddenTokens(forbiddenTokens);
  const povLabel = meta.povName || (meta.povCharacterId != null ? String(meta.povCharacterId) : 'unknown');
  const renderId = render && typeof render === 'object' ? (render.id ?? null) : null;
  const rawProse = render && typeof render === 'object' ? render.renderedProse : undefined;

  if (typeof rawProse !== 'string' || !rawProse.trim()) {
    const reason = rawProse == null
      ? 'missing_renderedProse'
      : (typeof rawProse !== 'string' ? 'non_string_renderedProse' : 'empty_renderedProse');
    audit.emptyOutputs += 1;
    audit.emptyOutputDetails.push({
      renderId,
      pov: povLabel,
      povCharacterId: meta.povCharacterId ?? null,
      reason,
    });
    return {
      ok: false,
      empty: true,
      reason,
      checked: 0,
      leaks: [],
    };
  }

  const leaksFound = [];
  for (const token of tokens) {
    audit.outputChecks += 1;
    if (rawProse.includes(token)) {
      const leak = {
        surface: 'output',
        renderId,
        pov: povLabel,
        povCharacterId: meta.povCharacterId ?? null,
        redactedToken: redactSecretToken(token),
        snippet: buildRedactedSnippet(rawProse, token),
      };
      audit.outputLeaks.push(leak);
      leaksFound.push(leak);
    }
  }

  return {
    ok: leaksFound.length === 0,
    empty: false,
    reason: null,
    checked: tokens.length,
    leaks: leaksFound,
  };
}

function summarizePovAudit(audit = {}) {
  const promptChecks = Number(audit.promptChecks || 0);
  const outputChecks = Number(audit.outputChecks || 0);
  const promptLeaks = Array.isArray(audit.promptLeaks) ? audit.promptLeaks : [];
  const outputLeaks = Array.isArray(audit.outputLeaks) ? audit.outputLeaks : [];
  const emptyOutputs = Number(audit.emptyOutputs || 0);
  const emptyOutputDetails = Array.isArray(audit.emptyOutputDetails) ? audit.emptyOutputDetails : [];

  const totalChecks = promptChecks + outputChecks;
  const totalLeaks = promptLeaks.length + outputLeaks.length;

  // Fail-closed predicate: requires non-zero prompt and output checks, zero empty outputs, and zero leaks.
  const verified =
    promptChecks > 0 &&
    outputChecks > 0 &&
    emptyOutputs === 0 &&
    promptLeaks.length === 0 &&
    outputLeaks.length === 0;

  // Fail-closed leakage rate: if either promptChecks or outputChecks is zero or emptyOutputs > 0,
  // never report a misleading 0.0 passing rate.
  const leakageRate = (promptChecks > 0 && outputChecks > 0 && emptyOutputs === 0)
    ? Number((totalLeaks / totalChecks).toFixed(4))
    : (totalChecks > 0 ? Number((Math.max(1, totalLeaks) / totalChecks).toFixed(4)) : 1);

  return {
    promptChecks,
    promptLeaks,
    outputChecks,
    outputLeaks,
    emptyOutputs,
    emptyOutputDetails,
    leakageRate,
    verified,
    // Backward-compatible summary keys
    checks: totalChecks,
    leaks: totalLeaks,
  };
}

module.exports = {
  redactSecretToken,
  buildRedactedSnippet,
  createPovAuditAccumulator,
  auditPromptPayload,
  auditRenderedProseOutput,
  summarizePovAudit,
};
