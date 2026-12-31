/**
 * Equity Variation Alerts — Serverless Portfolio Monitor with Resilient Gemini AI
 *
 * Monitors NSE/BSE equities tracked in a Google Sheet, filters daily percentage moves
 * against price-tiered variation thresholds, enriches flagged movers with 7-day Google News
 * RSS catalysts and Gemini AI triage, and emails a formatted HTML digest every trading day.
 *
 * REQUIRED SCRIPT PROPERTIES (Project Settings -> Script Properties):
 *   - RECIPIENT_EMAIL : Destination email address (comma-separated for multiple recipients)
 *   - GEMINI_API_KEY  : (Optional) Free-tier Gemini API key from Google AI Studio.
 *                       If omitted, the script still sends deterministic non-AI alerts.
 *   - GEMINI_MODEL    : (Optional) Pin a specific Gemini model ID (overrides auto-discovery).
 */

const CONFIG = {
  SHEET_NAME: 'Live Equity Feed',
  TIMEZONE: 'Asia/Kolkata',

  // Price-tiered daily variation thresholds (evaluated top-to-bottom by Last Traded Price)
  VARIATION_TIERS: [
    { maxPrice: 50,       threshold: 0.10, label: '<₹50 (≥10%)' },
    { maxPrice: 200,      threshold: 0.05, label: '₹50–₹200 (≥5%)' },
    { maxPrice: 500,      threshold: 0.04, label: '₹200–₹500 (≥4%)' },
    { maxPrice: 2000,     threshold: 0.03, label: '₹500–₹2000 (≥3%)' },
    { maxPrice: Infinity, threshold: 0.02, label: '≥₹2000 (≥2%)' }
  ],

  // Daily trigger schedule (Apps Script nearMinute fires within ±15 min of target)
  TRIGGER_HOUR: 12,
  TRIGGER_NEAR_MINUTE: 30,

  // Free-tier Gemini model routing: fastest low-latency models ahead of heavier fallbacks
  DEFAULT_MODEL: 'gemini-helium',
  FALLBACK_MODELS: [
    'gemini-helium',
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen'
  ],
  PRIMARY_TRANSIENT_RETRY_DELAY_MS: 3000, // Single retry on transient HTTP 503/429
  MODEL_DISCOVERY_TTL_DAYS: 7,            // Re-scan v1beta/models weekly for newer GA models

  // Token, rate-limit, and Apps Script 6-minute execution guardrails
  MAX_AI_STOCKS: 15,          // Cap AI enrichment to top 15 largest movers in 1 batched call
  MAX_HEADLINES_PER_STOCK: 3, // Recent Google News RSS headlines per flagged equity
  MAX_HEADLINE_CHARS: 110,    // Truncate headline length to bound input tokens
  MAX_PROMPT_CHARS: 16000,    // Hard prompt ceiling (~4,000 input tokens)
  MAX_OUTPUT_TOKENS: 4096,    // Output token ceiling (accommodates structured JSON + minimal thinking)
  AI_TIME_BUDGET_MS: 120000,  // Hard 2-minute AI ceiling so email always sends under 6-minute limit

  // Exchange market holidays (YYYY-MM-DD) — update annually from NSE holiday calendar
  MARKET_HOLIDAYS: [
    '2026-01-26', '2026-03-03', '2026-03-26', '2026-03-31',
    '2026-04-03', '2026-04-14', '2026-05-01', '2026-05-28',
    '2026-06-26', '2026-09-14', '2026-10-02', '2026-10-20',
    '2026-11-10', '2026-11-24', '2026-12-25',
    '2027-01-26', '2027-03-22', '2027-04-14', '2027-05-01',
    '2027-08-15', '2027-10-02', '2027-12-25'
  ]
};

/**
 * Installs (or replaces) the daily time-driven trigger in CONFIG.TIMEZONE.
 * Run once from the Apps Script editor after configuring Script Properties.
 */
function setupDailyTrigger() {
  const existing = ScriptApp.getProjectTriggers();
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === 'sendDailyEquityAlerts') {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }

  ScriptApp.newTrigger('sendDailyEquityAlerts')
    .timeBased()
    .everyDays(1)
    .atHour(CONFIG.TRIGGER_HOUR)
    .nearMinute(CONFIG.TRIGGER_NEAR_MINUTE)
    .inTimezone(CONFIG.TIMEZONE)
    .create();

  console.log(
    'Daily trigger installed for ~' +
    CONFIG.TRIGGER_HOUR + ':' + String(CONFIG.TRIGGER_NEAR_MINUTE).padStart(2, '0') +
    ' (' + CONFIG.TIMEZONE + '; weekends and holidays auto-skipped).'
  );
}

/**
 * Manual test entry point — bypasses weekend/holiday guards so you can verify anytime.
 */
function testRunNow() {
  sendDailyEquityAlerts({ forceRun: true });
}

/**
 * Manual diagnostic helper — queries the Gemini Models API and logs the top candidate model.
 */
function refreshLatestGeminiModel() {
  const apiKey = (PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') || '').trim();
  if (!apiKey) {
    console.log('Set GEMINI_API_KEY in Project Settings -> Script Properties first.');
    return;
  }
  const discovered = discoverLatestEverydayModel_(apiKey);
  console.log('Discovered everyday model: ' + (discovered || 'None found'));
}

/**
 * Resolves the price-tier variation rule for a given last traded price (LTP).
 */
function getTierForPrice_(ltp) {
  for (let i = 0; i < CONFIG.VARIATION_TIERS.length; i++) {
    if (ltp < CONFIG.VARIATION_TIERS[i].maxPrice) {
      return CONFIG.VARIATION_TIERS[i];
    }
  }
  return CONFIG.VARIATION_TIERS[CONFIG.VARIATION_TIERS.length - 1];
}

/**
 * Main scheduled handler.
 * Reads live quotes from the sheet, applies 5-tier variation filters, runs bounded AI enrichment,
 * and delivers the HTML + plain-text alert email.
 */
function sendDailyEquityAlerts(options) {
  const startMs = Date.now();
  const elapsed = function () { return ((Date.now() - startMs) / 1000).toFixed(1) + 's'; };

  const recipientEmail = (PropertiesService.getScriptProperties().getProperty('RECIPIENT_EMAIL') || '').trim();
  if (!recipientEmail) {
    throw new Error('RECIPIENT_EMAIL is not set in Project Settings -> Script Properties.');
  }

  const forceRun = Boolean(options && options.forceRun);
  const now = new Date();
  const todayIso = Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const todayPretty = Utilities.formatDate(now, CONFIG.TIMEZONE, 'dd MMM yyyy');
  const snapshotTime = Utilities.formatDate(now, CONFIG.TIMEZONE, 'h:mm a') + ' IST';
  const dayOfWeek = Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'u')); // 1=Mon ... 6=Sat, 7=Sun

  // Skip non-trading days unless explicitly invoked via testRunNow()
  if (!forceRun) {
    if (dayOfWeek === 6 || dayOfWeek === 7) {
      console.log('Weekend (' + todayIso + ') — markets closed. Skipping email.');
      return;
    }
    if (CONFIG.MARKET_HOLIDAYS.indexOf(todayIso) !== -1) {
      console.log('Market holiday (' + todayIso + ') — markets closed. Skipping email.');
      return;
    }
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) {
    throw new Error('Sheet "' + CONFIG.SHEET_NAME + '" not found.');
  }

  // Expected columns (0-indexed) in Live Equity Feed:
  // 0:ISIN, 1:Name, 2:Ticker, 3:Status, 4:Baseline, 5:LivePrice, 6:PrevClose, 7:DailyChangePct,
  // 8:Tier, 9:Threshold, 10:Flagged, 11:52WHigh, 12:52WLow, 13:MCapCr, 14:PE, 15:ROE, 16:SourceURL
  const lastRow = sheet.getLastRow();
  const values = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, 17).getValues() : [];

  const flagged = [];
  let activeTracked = 0;

  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const name = String(row[1] || '').trim();
    const ticker = String(row[2] || '').trim();
    const status = String(row[3] || '').trim().toLowerCase();
    const livePrice = toFiniteNumber_(row[5]);
    const prevClose = toFiniteNumber_(row[6]);
    const changePct = toFiniteNumber_(row[7]); // Stored as decimal (e.g., 0.0528 = 5.28%)

    if (!name || !ticker) continue;
    if (status && status !== 'active') continue;
    if (livePrice === null || changePct === null || livePrice <= 0) continue;

    activeTracked++;

    const tierObj = getTierForPrice_(livePrice);
    const absMove = Math.abs(changePct);

    if (absMove >= tierObj.threshold) {
      flagged.push({
        name: name,
        ticker: ticker,
        livePrice: livePrice,
        prevClose: prevClose,
        changePct: changePct,
        absMove: absMove,
        tier: tierObj.label,
        threshold: tierObj.threshold,
        // Clamp 52W range against livePrice so intraday breakouts/breakdowns never look inverted
        high52: (function () {
          const h = toFiniteNumber_(row[11]);
          return h !== null ? Math.max(h, livePrice) : null;
        })(),
        low52: (function () {
          const l = toFiniteNumber_(row[12]);
          return l !== null ? Math.min(l, livePrice) : null;
        })(),
        mcapCr: toFiniteNumber_(row[13]),
        pe: toFiniteNumber_(row[14]),
        roe: toFiniteNumber_(row[15]),
        sourceUrl: String(row[16] || '').trim()
      });
    }
  }

  // Sort ascending by Daily Change %: biggest % loser at top -> highest % gainer at bottom
  flagged.sort(function (a, b) {
    if (a.changePct !== b.changePct) return a.changePct - b.changePct;
    return b.livePrice - a.livePrice;
  });

  console.log('[' + elapsed() + '] Scanned ' + activeTracked + ' active equities -> ' + flagged.length + ' flagged.');

  const dashboardUrl = ss.getUrl();
  const subject = 'Daily Equity Variation Alerts - ' + todayPretty;

  // Send a brief confirmation email when zero equities cross thresholds (0 AI calls)
  if (flagged.length === 0) {
    const html = buildZeroAlertHtml_(todayPretty, snapshotTime, activeTracked, dashboardUrl);
    const plain =
      'Daily Equity Variation Alerts - ' + todayPretty + ' (' + snapshotTime + ')\n\n' +
      'No active portfolio equities crossed your 5-tier variation thresholds today ' +
      '(<₹50 ≥10%, ₹50–₹200 ≥5%, ₹200–₹500 ≥4%, ₹500–₹2000 ≥3%, ≥₹2000 ≥2%) ' +
      'across ' + activeTracked + ' tracked equities.\n\n' +
      'Live Dashboard: ' + dashboardUrl;
    MailApp.sendEmail({
      to: recipientEmail,
      subject: subject,
      body: plain,
      htmlBody: html
    });
    console.log('[' + elapsed() + '] Sent 0-alert confirmation email.');
    return;
  }

  // Optional AI enrichment — fails open so deterministic email always delivers
  const aiResult = runAiEnrichmentSafe_(flagged, todayPretty, startMs);
  console.log(
    '[' + elapsed() + '] AI phase done -> ' +
    (aiResult.ok ? 'OK (' + aiResult.modelUsed + ')' : 'Fallback (' + aiResult.reason + ')')
  );

  const htmlBody = buildAlertEmailHtml_(flagged, activeTracked, todayPretty, snapshotTime, dashboardUrl, aiResult);
  const plainBody = buildAlertEmailPlain_(flagged, activeTracked, todayPretty, snapshotTime, dashboardUrl, aiResult);

  MailApp.sendEmail({
    to: recipientEmail,
    subject: subject,
    body: plainBody,
    htmlBody: htmlBody
  });

  console.log('[' + elapsed() + '] Email sent.');
}

/**
 * Enriches up to CONFIG.MAX_AI_STOCKS flagged equities with:
 *   1) Last-7-days news catalyst (via parallel Google News RSS)
 *   2) Priority triage (Worth Checking / Monitor / Routine Noise)
 *   3) 52-week range & fundamental context
 * Always fails open on missing key, API errors, or time-budget exhaustion.
 */
function runAiEnrichmentSafe_(flagged, todayPretty, startMs) {
  const props = PropertiesService.getScriptProperties();
  const apiKey = (props.getProperty('GEMINI_API_KEY') || '').trim();
  if (!apiKey) {
    return { ok: false, reason: 'GEMINI_API_KEY not configured in Script Properties', insightsByTicker: {} };
  }

  try {
    // Prioritize the largest absolute movers if > MAX_AI_STOCKS trigger (table order stays unchanged)
    const targetStocks = flagged
      .slice()
      .sort(function (a, b) { return b.absMove - a.absMove; })
      .slice(0, CONFIG.MAX_AI_STOCKS);

    // Fetch all RSS feeds in parallel (~1-2s total vs minutes sequentially)
    const headlinesByIdx = fetchGoogleNewsRssParallel_(targetStocks);
    console.log('[' + ((Date.now() - startMs) / 1000).toFixed(1) + 's] Parallel RSS fetch complete for ' + targetStocks.length + ' stocks.');

    if (Date.now() - startMs > CONFIG.AI_TIME_BUDGET_MS) {
      return { ok: false, reason: 'Time budget reached before AI call', insightsByTicker: {} };
    }

    const batch = targetStocks.map(function (s, idx) {
      return { stock: s, headlines: headlinesByIdx[idx] || [] };
    });

    const prompt = buildBatchPrompt_(batch, todayPretty);
    const response = callGeminiWithResilience_(apiKey, prompt, startMs);

    if (!response.ok || !response.parsed) {
      return { ok: false, reason: response.reason || 'All Gemini models unavailable', insightsByTicker: {} };
    }

    const insightsByTicker = {};
    const items = Array.isArray(response.parsed.items) ? response.parsed.items : [];
    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      if (item && item.ticker) {
        insightsByTicker[String(item.ticker).trim().toUpperCase()] = {
          triage: normalizeTriage_(item.triage),
          catalyst: String(item.catalyst || 'No major news found').trim(),
          technical: String(item.technical_fundamental || '').trim()
        };
      }
    }

    return {
      ok: true,
      modelUsed: response.modelUsed,
      portfolioPulse: String(response.parsed.portfolio_pulse || '').trim(),
      insightsByTicker: insightsByTicker,
      truncatedCount: Math.max(0, flagged.length - targetStocks.length)
    };
  } catch (err) {
    console.log('AI enrichment unexpected error: ' + err);
    return { ok: false, reason: String(err.message || err), insightsByTicker: {} };
  }
}

/**
 * Fetches last-7-days Google News RSS headlines for all target equities in parallel.
 * Uses UrlFetchApp.fetchAll() to avoid sequential network latency inside Apps Script's 6-min limit.
 */
function fetchGoogleNewsRssParallel_(stocks) {
  const results = new Array(stocks.length);
  for (let i = 0; i < stocks.length; i++) results[i] = [];

  try {
    const requests = stocks.map(function (s) {
      const cleanSymbol = s.ticker.replace(/^(NSE|BSE|BOM):/i, '');
      const query = '"' + s.name + '" OR ' + cleanSymbol + ' stock India when:7d';
      return {
        url:
          'https://news.google.com/rss/search?q=' +
          encodeURIComponent(query) +
          '&hl=en-IN&gl=IN&ceid=IN:en',
        muteHttpExceptions: true,
        followRedirects: true
      };
    });

    const responses = UrlFetchApp.fetchAll(requests);

    for (let i = 0; i < responses.length; i++) {
      try {
        if (responses[i].getResponseCode() !== 200) continue;
        const doc = XmlService.parse(responses[i].getContentText());
        const channel = doc.getRootElement().getChild('channel');
        if (!channel) continue;

        const items = channel.getChildren('item');
        const limit = Math.min(items.length, CONFIG.MAX_HEADLINES_PER_STOCK);
        const headlines = [];

        for (let k = 0; k < limit; k++) {
          const title = (items[k].getChildText('title') || '').replace(/\s+/g, ' ').trim();
          const pubDate = (items[k].getChildText('pubDate') || '').trim();
          if (!title) continue;
          const shortDate = pubDate ? pubDate.slice(0, 16) : '';
          const compact = (shortDate ? '[' + shortDate + '] ' : '') + title;
          headlines.push(compact.slice(0, CONFIG.MAX_HEADLINE_CHARS));
        }
        results[i] = headlines;
      } catch (parseErr) {
        // Ignore isolated XML parse issues on individual tickers
      }
    }
  } catch (e) {
    console.log('Parallel RSS fetch warning: ' + e);
  }
  return results;
}

/**
 * Builds a single compact, token-bounded prompt for all flagged equities in the batch.
 */
function buildBatchPrompt_(batch, todayPretty) {
  const rowsText = batch.map(function (entry) {
    const s = entry.stock;
    const pctStr = (s.changePct >= 0 ? '+' : '') + (s.changePct * 100).toFixed(2) + '%';
    const range52 =
      s.low52 !== null && s.high52 !== null
        ? '₹' + s.low52.toFixed(2) + '-₹' + s.high52.toFixed(2)
        : 'N/A';
    const mcap = s.mcapCr !== null ? '₹' + Math.round(s.mcapCr) + 'Cr' : 'N/A';
    const pe = s.pe !== null ? s.pe.toFixed(1) : 'N/A';
    const roe = s.roe !== null ? (s.roe * 100).toFixed(1) + '%' : 'N/A';
    const news = entry.headlines.length > 0 ? entry.headlines.join(' | ') : 'None';

    return (
      '- ' + s.ticker + ' (' + s.name + '): ' +
      'Price=₹' + s.livePrice.toFixed(2) + ', Move=' + pctStr + ', Tier=' + s.tier +
      ', 52W=' + range52 + ', MCap=' + mcap + ', PE=' + pe + ', ROE=' + roe +
      ' | RSS News: ' + news
    );
  }).join('\n');

  const prompt =
    'You are an Indian equity portfolio analyst reviewing flagged daily movers on ' + todayPretty + '.\n' +
    'Return ONLY valid JSON with this exact structure (no markdown, no extra text):\n' +
    '{"portfolio_pulse":"1-2 concise sentences summarizing today\'s biggest flagged mover themes",' +
    '"items":[{"ticker":"NSE:EXAMPLE","triage":"Worth Checking|Monitor|Routine Noise",' +
    '"catalyst":"<=16 words summarizing why it moved from RSS news, or \'No major news found\'",' +
    '"technical_fundamental":"<=16 words noting 52W high/low proximity or P/E/MCap/ROE context"}]}\n\n' +
    'Rules:\n' +
    '- Do NOT invent news; rely strictly on the last-7-days RSS headlines provided.\n' +
    '- Mark "Worth Checking" for ₹200+ stocks crossing thresholds, sharp drops, 52W breakouts/breakdowns, or clear news catalysts.\n' +
    '- Mark "Routine Noise" for low-priced/micro-cap moves with no news catalyst.\n' +
    '- Include every ticker listed below.\n\n' +
    'Flagged Equities:\n' + rowsText;

  return prompt.slice(0, CONFIG.MAX_PROMPT_CHARS);
}

/**
 * Orchestrates Gemini API calls with:
 *   - Weekly live model discovery + optional manual pin + fastest-first fallback chain
 *   - Fail-fast on HTTP 401/403 auth errors
 *   - Single transient retry (3s backoff) on primary model HTTP 503/429
 *   - Strict AI_TIME_BUDGET_MS guard so email delivery never risks the 6-minute timeout
 */
function callGeminiWithResilience_(apiKey, prompt, startMs) {
  const candidates = getCandidateModels_(apiKey, false);
  const tried = {};
  let lastReason = '';

  const tryList = function (models, allowPrimaryRetry) {
    for (let i = 0; i < models.length; i++) {
      if (Date.now() - startMs > CONFIG.AI_TIME_BUDGET_MS) {
        lastReason = 'AI time budget reached';
        return null;
      }
      const model = models[i];
      if (!model || tried[model]) continue;
      tried[model] = true;

      console.log('[' + ((Date.now() - startMs) / 1000).toFixed(1) + 's] Trying Gemini model: ' + model);
      let attempt = invokeSingleModel_(apiKey, model, prompt);
      if (attempt.ok) return attempt;

      if (attempt.fatalAuth) {
        console.log('Fatal auth error -> ' + attempt.reason + ' (aborting fallback loop)');
        return { ok: false, fatalAuth: true, reason: attempt.reason };
      }

      if (allowPrimaryRetry && i === 0 && (attempt.code === 503 || attempt.code === 429)) {
        if (Date.now() - startMs + CONFIG.PRIMARY_TRANSIENT_RETRY_DELAY_MS <= CONFIG.AI_TIME_BUDGET_MS) {
          console.log('Transient HTTP ' + attempt.code + ' on ' + model + ' — retrying once after 3s...');
          Utilities.sleep(CONFIG.PRIMARY_TRANSIENT_RETRY_DELAY_MS);
          attempt = invokeSingleModel_(apiKey, model, prompt);
          if (attempt.ok) return attempt;
        }
      }

      lastReason = model + ': ' + attempt.reason;
      console.log('Model failed -> ' + lastReason);
      Utilities.sleep(800);
    }
    return null;
  };

  let winner = tryList(candidates, true);
  if (winner) return winner;

  // If all cached/fallback models fail, refresh live model discovery once if within time budget
  if (Date.now() - startMs <= CONFIG.AI_TIME_BUDGET_MS) {
    const refreshed = getCandidateModels_(apiKey, true);
    winner = tryList(refreshed, false);
    if (winner) return winner;
  }

  return { ok: false, reason: lastReason || 'No working Gemini model found' };
}

/**
 * JSON Schema passed via generationConfig.responseJsonSchema for grammar-constrained output.
 */
function getAlertResponseSchema_() {
  return {
    type: 'object',
    properties: {
      portfolio_pulse: { type: 'string' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ticker: { type: 'string' },
            triage: {
              type: 'string',
              enum: ['Worth Checking', 'Monitor', 'Routine Noise']
            },
            catalyst: { type: 'string' },
            technical_fundamental: { type: 'string' }
          },
          required: ['ticker', 'triage', 'catalyst', 'technical_fundamental']
        }
      }
    },
    required: ['portfolio_pulse', 'items']
  };
}

/**
 * Invokes a single Gemini model with a 3-tier HTTP 400 compatibility ladder:
 *   1) Full structured JSON schema + model-appropriate thinkingConfig
 *   2) JSON MIME type without thinkingConfig/schema (if a model rejects either parameter)
 *   3) Bare { contents } payload (universal generateContent contract)
 */
function invokeSingleModel_(apiKey, model, prompt) {
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) +
    ':generateContent?key=' +
    encodeURIComponent(apiKey);

  const baseGenConfig = {
    maxOutputTokens: CONFIG.MAX_OUTPUT_TOKENS,
    responseMimeType: 'application/json',
    responseJsonSchema: getAlertResponseSchema_()
  };

  // Route thinkingLevel strictly by model capability (MINIMAL returns 400 on 3.8-flash and non-Helium Gemini 4)
  const genConfigWithThinking = Object.assign({}, baseGenConfig);
  if (/(helium|3\.5-flash-lite|3\.6-flash|3\.1-flash-lite)/.test(model)) {
    genConfigWithThinking.thinkingConfig = {
      thinkingLevel: 'MINIMAL',
      includeThoughts: false
    };
  } else if (/(3\.8-flash|hydrogen|neon|carbon|4-|3\.)/.test(model)) {
    genConfigWithThinking.thinkingConfig = {
      thinkingLevel: 'LOW',
      includeThoughts: false
    };
  }

  let res = postJson_(url, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: genConfigWithThinking
  });

  if (res.code === 400) {
    console.log('HTTP 400 on ' + model + ' — retrying without thinkingConfig/schema.');
    res = postJson_(url, {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        maxOutputTokens: CONFIG.MAX_OUTPUT_TOKENS,
        responseMimeType: 'application/json'
      }
    });
  }

  if (res.code === 400) {
    console.log('HTTP 400 again on ' + model + ' — retrying with bare { contents } payload.');
    res = postJson_(url, { contents: [{ parts: [{ text: prompt }] }] });
  }

  if (res.code === 401 || res.code === 403) {
    return { ok: false, fatalAuth: true, code: res.code, reason: 'Auth error (HTTP ' + res.code + ') — check GEMINI_API_KEY' };
  }

  if (res.code !== 200) {
    return { ok: false, code: res.code, reason: 'HTTP ' + res.code };
  }

  try {
    const data = JSON.parse(res.body);
    const candidate = data && data.candidates && data.candidates[0];
    const parts = candidate && candidate.content && candidate.content.parts;
    if (!parts || !parts.length) {
      return { ok: false, code: 200, reason: 'Empty model response' };
    }

    // Filter out internal thought parts if a model ever emits them
    const nonThoughtParts = parts.filter(function (p) { return !p.thought && p.text; });
    const textParts = nonThoughtParts.length > 0 ? nonThoughtParts : parts;
    const rawText = textParts.map(function (p) { return p.text || ''; }).join('\n').trim();
    const parsed = extractJsonObject_(rawText);
    if (!parsed || !Array.isArray(parsed.items)) {
      const fin = (candidate && candidate.finishReason) || 'unknown';
      return { ok: false, code: 200, reason: 'Invalid JSON structure (finishReason=' + fin + ')' };
    }

    return { ok: true, modelUsed: model, parsed: parsed };
  } catch (e) {
    return { ok: false, code: 200, reason: 'Parse error: ' + e.message };
  }
}

/**
 * Builds the deduplicated candidate list:
 * [Manual GEMINI_MODEL pin] -> [Weekly Auto-Discovered Model] -> [DEFAULT_MODEL] -> [FALLBACK_MODELS]
 */
function getCandidateModels_(apiKey, forceRefresh) {
  const props = PropertiesService.getScriptProperties();
  const manualPin = (props.getProperty('GEMINI_MODEL') || '').trim();
  let discovered = (props.getProperty('DISCOVERED_LATEST_MODEL') || '').trim();
  const discoveredAt = Number(props.getProperty('DISCOVERED_LATEST_AT') || '0');
  const ttlMs = CONFIG.MODEL_DISCOVERY_TTL_DAYS * 24 * 60 * 60 * 1000;

  if (forceRefresh || !discovered || (Date.now() - discoveredAt > ttlMs)) {
    const latest = discoverLatestEverydayModel_(apiKey);
    if (latest) {
      discovered = latest;
      props.setProperty('DISCOVERED_LATEST_MODEL', latest);
      props.setProperty('DISCOVERED_LATEST_AT', String(Date.now()));
    }
  }

  const ordered = [];
  const addUnique = function (m) {
    if (m && ordered.indexOf(m) === -1) ordered.push(m);
  };

  addUnique(manualPin);
  addUnique(discovered);
  addUnique(CONFIG.DEFAULT_MODEL);
  for (let i = 0; i < CONFIG.FALLBACK_MODELS.length; i++) {
    addUnique(CONFIG.FALLBACK_MODELS[i]);
  }
  return ordered;
}

/**
 * Queries v1beta/models to select the newest active everyday Gemini text model.
 */
function discoverLatestEverydayModel_(apiKey) {
  try {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(apiKey);
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return '';

    const data = JSON.parse(res.getContentText());
    const models = Array.isArray(data.models) ? data.models : [];

    const scored = [];
    for (let i = 0; i < models.length; i++) {
      const m = models[i];
      const methods = m.supportedGenerationMethods || [];
      if (methods.indexOf('generateContent') === -1) continue;

      const id = String(m.name || '').replace(/^models\//, '').toLowerCase();
      if (!id.startsWith('gemini-')) continue;

      // Exclude non-text, specialized, or legacy retired model families
      if (/(embedding|aqa|imagen|veo|tts|audio|live|robotics|computer-use|deep-research|vision|1\.0|1\.5|2\.0|2\.5)/.test(id)) {
        continue;
      }

      let score = 0;
      if (/(helium|hydrogen|lithium|neon|flash)/.test(id)) score += 100;
      if (/lite/.test(id)) score -= 5;
      if (/(pro|ultra)/.test(id)) score -= 60;
      if (/(exp|experimental|preview)/.test(id)) score -= 25;

      const verMatch = id.match(/(\d+(?:\.\d+)?)/);
      if (verMatch) score += parseFloat(verMatch[1]) * 20;

      if (id === 'gemini-helium') score += 200;
      else if (id.indexOf('helium') !== -1) score += 110;
      if (id.indexOf('hydrogen') !== -1) score += 90;

      scored.push({ id: id, score: score });
    }

    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.length > 0 ? scored[0].id : '';
  } catch (e) {
    console.log('Model discovery failed: ' + e);
    return '';
  }
}

function postJson_(url, payload) {
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  return { code: res.getResponseCode(), body: res.getContentText() };
}

/**
 * Escapes raw ASCII control characters (0x00-0x1F) occurring inside JSON string literals
 * so unescaped newlines/tabs from fallback models never crash JSON.parse().
 */
function sanitizeJsonControlChars_(str) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = str.charCodeAt(i);
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === '\\') {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (code < 0x20) {
        if (ch === '\n') out += '\\n';
        else if (ch === '\r') out += '\\r';
        else if (ch === '\t') out += '\\t';
        else out += ' ';
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out;
}

function extractJsonObject_(text) {
  if (!text) return null;
  let cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const candidates = [cleaned];
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    candidates.push(cleaned.slice(start, end + 1));
  }
  for (let i = 0; i < candidates.length; i++) {
    try {
      return JSON.parse(candidates[i]);
    } catch (e1) {
      try {
        return JSON.parse(sanitizeJsonControlChars_(candidates[i]));
      } catch (e2) {}
    }
  }
  return null;
}

function normalizeTriage_(val) {
  const v = String(val || '').toLowerCase();
  if (v.indexOf('worth') !== -1 || v.indexOf('action') !== -1) return 'Worth Checking';
  if (v.indexOf('noise') !== -1 || v.indexOf('routine') !== -1) return 'Routine Noise';
  return 'Monitor';
}

function toFiniteNumber_(val) {
  if (typeof val === 'number' && isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[₹,%\s]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    return isFinite(n) ? n : null;
  }
  return null;
}

function escapeHtml_(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildZeroAlertHtml_(todayPretty, snapshotTime, activeTracked, dashboardUrl) {
  return (
    '<div style="font-family:Arial,sans-serif;max-width:680px;color:#1f2937;line-height:1.5;">' +
    '<h2 style="margin:0 0 6px;color:#0f172a;">Daily Equity Variation Alerts — ' + escapeHtml_(todayPretty) + '</h2>' +
    '<p style="margin:0 0 12px;font-size:12px;color:#64748b;">Snapshot taken at ' + escapeHtml_(snapshotTime) + '</p>' +
    '<p style="margin:0 0 14px;">No active portfolio equities crossed your 5-tier variation thresholds today ' +
    '(&lt;₹50 ≥10% | ₹50–₹200 ≥5% | ₹200–₹500 ≥4% | ₹500–₹2000 ≥3% | ≥₹2000 ≥2%) ' +
    'across <b>' + activeTracked + '</b> tracked equities.</p>' +
    '<p><a href="' + escapeHtml_(dashboardUrl) + '" style="display:inline-block;padding:10px 16px;background:#1d4ed8;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">Open Live Variation Dashboard</a></p>' +
    '</div>'
  );
}

function buildAlertEmailHtml_(flagged, activeTracked, todayPretty, snapshotTime, dashboardUrl, aiResult) {
  let gainers = 0;
  let losers = 0;
  const tierCounts = {};

  for (let i = 0; i < flagged.length; i++) {
    if (flagged[i].changePct >= 0) gainers++; else losers++;
    tierCounts[flagged[i].tier] = (tierCounts[flagged[i].tier] || 0) + 1;
  }

  const tierBreakdown = CONFIG.VARIATION_TIERS
    .filter(function (t) { return tierCounts[t.label]; })
    .map(function (t) { return '<b>' + tierCounts[t.label] + '</b> in ' + escapeHtml_(t.label); })
    .join(' &nbsp;|&nbsp; ');

  let aiBanner = '';
  if (aiResult.ok && aiResult.portfolioPulse) {
    aiBanner =
      '<div style="background:#eff6ff;border-left:4px solid #2563eb;padding:12px 14px;margin:14px 0;border-radius:4px;">' +
      '<div style="font-weight:bold;color:#1e40af;margin-bottom:4px;">AI Portfolio Pulse <span style="font-weight:normal;font-size:12px;color:#64748b;">(' + escapeHtml_(aiResult.modelUsed) + ')</span></div>' +
      '<div style="font-size:14px;color:#1e293b;">' + escapeHtml_(aiResult.portfolioPulse) + '</div>' +
      '</div>';
  }

  const rowsHtml = flagged.map(function (s) {
    const pctStr = (s.changePct >= 0 ? '+' : '') + (s.changePct * 100).toFixed(2) + '%';
    const pctColor = s.changePct >= 0 ? '#15803d' : '#b91c1c';
    const range52 =
      s.low52 !== null && s.high52 !== null
        ? '₹' + s.low52.toFixed(2) + ' – ₹' + s.high52.toFixed(2)
        : '—';

    const ai = aiResult.insightsByTicker[s.ticker.toUpperCase()];
    let triageBadge = '';
    if (ai) {
      const bg = ai.triage === 'Worth Checking' ? '#fee2e2' : (ai.triage === 'Routine Noise' ? '#f1f5f9' : '#fef3c7');
      const fg = ai.triage === 'Worth Checking' ? '#991b1b' : (ai.triage === 'Routine Noise' ? '#475569' : '#92400e');
      triageBadge = '<span style="display:inline-block;padding:2px 7px;border-radius:10px;font-size:11px;font-weight:bold;background:' + bg + ';color:' + fg + ';">' + escapeHtml_(ai.triage) + '</span>';
    }

    const linkHtml = s.sourceUrl
      ? '<a href="' + escapeHtml_(s.sourceUrl) + '" style="color:#1d4ed8;text-decoration:none;">Screener</a>'
      : '—';

    let aiCells = '';
    if (aiResult.ok) {
      aiCells =
        '<td style="padding:8px;border-bottom:1px solid #e2e8f0;">' + (triageBadge || '—') + '</td>' +
        '<td style="padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">' +
        (ai ? escapeHtml_(ai.catalyst) : '—') +
        (ai && ai.technical ? '<br><span style="color:#64748b;">' + escapeHtml_(ai.technical) + '</span>' : '') +
        '</td>';
    }

    return (
      '<tr>' +
      '<td style="padding:8px;border-bottom:1px solid #e2e8f0;"><b>' + escapeHtml_(s.name) + '</b><br><span style="font-size:12px;color:#64748b;">' + escapeHtml_(s.ticker) + '</span></td>' +
      '<td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:right;white-space:nowrap;">₹' + s.livePrice.toFixed(2) + '</td>' +
      '<td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:bold;color:' + pctColor + ';white-space:nowrap;">' + pctStr + '</td>' +
      '<td style="padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;white-space:nowrap;">' + escapeHtml_(s.tier) + '</td>' +
      '<td style="padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;white-space:nowrap;">' + range52 + '</td>' +
      aiCells +
      '<td style="padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;">' + linkHtml + '</td>' +
      '</tr>'
    );
  }).join('');

  const aiHeaders = aiResult.ok
    ? '<th style="padding:8px;text-align:left;">Triage</th><th style="padding:8px;text-align:left;">News Catalyst &amp; Setup</th>'
    : '';

  const footerNote = aiResult.ok
    ? (aiResult.truncatedCount > 0 ? '<p style="font-size:12px;color:#64748b;">Note: AI commentary capped at top ' + CONFIG.MAX_AI_STOCKS + ' movers to stay fast and within free-tier limits.</p>' : '')
    : '<p style="font-size:12px;color:#64748b;">AI commentary skipped today (' + escapeHtml_(aiResult.reason) + '). Deterministic variation alerts delivered as usual.</p>';

  return (
    '<div style="font-family:Arial,sans-serif;max-width:920px;color:#0f172a;line-height:1.45;">' +
    '<h2 style="margin:0 0 4px;">Daily Equity Variation Alerts — ' + escapeHtml_(todayPretty) + '</h2>' +
    '<p style="margin:0 0 10px;font-size:12px;color:#64748b;">Snapshot taken at ' + escapeHtml_(snapshotTime) + ' &nbsp;•&nbsp; Ordered: Biggest Losers → Biggest Gainers</p>' +
    '<p style="margin:0 0 12px;color:#475569;font-size:14px;">' +
    '<b>' + flagged.length + '</b> flagged out of ' + activeTracked + ' active equities &nbsp;|&nbsp; ' +
    '<span style="color:#b91c1c;">' + losers + ' Losers</span> / <span style="color:#15803d;">' + gainers + ' Gainers</span>' +
    (tierBreakdown ? '<br><span style="font-size:12px;color:#64748b;">' + tierBreakdown + '</span>' : '') +
    '</p>' +
    aiBanner +
    '<table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:8px;">' +
    '<thead><tr style="background:#f8fafc;border-bottom:2px solid #cbd5e1;color:#334155;">' +
    '<th style="padding:8px;text-align:left;">Security</th>' +
    '<th style="padding:8px;text-align:right;">Price</th>' +
    '<th style="padding:8px;text-align:right;">Change</th>' +
    '<th style="padding:8px;text-align:left;">Rule</th>' +
    '<th style="padding:8px;text-align:left;">52W Range</th>' +
    aiHeaders +
    '<th style="padding:8px;text-align:left;">Link</th>' +
    '</tr></thead><tbody>' + rowsHtml + '</tbody></table>' +
    '<p style="margin:16px 0 8px;"><a href="' + escapeHtml_(dashboardUrl) + '" style="display:inline-block;padding:10px 16px;background:#1d4ed8;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">Open Live Variation Dashboard</a></p>' +
    footerNote +
    '</div>'
  );
}

function buildAlertEmailPlain_(flagged, activeTracked, todayPretty, snapshotTime, dashboardUrl, aiResult) {
  const lines = [
    'Daily Equity Variation Alerts - ' + todayPretty + ' (' + snapshotTime + ')',
    flagged.length + ' flagged out of ' + activeTracked + ' active equities (Losers -> Gainers).',
    ''
  ];
  if (aiResult.ok && aiResult.portfolioPulse) {
    lines.push('AI Pulse (' + aiResult.modelUsed + '): ' + aiResult.portfolioPulse, '');
  }
  for (let i = 0; i < flagged.length; i++) {
    const s = flagged[i];
    const pct = (s.changePct >= 0 ? '+' : '') + (s.changePct * 100).toFixed(2) + '%';
    const ai = aiResult.insightsByTicker[s.ticker.toUpperCase()];
    lines.push(
      s.name + ' (' + s.ticker + ') | ₹' + s.livePrice.toFixed(2) + ' (' + pct + ') | ' + s.tier +
      (ai ? ' | [' + ai.triage + '] ' + ai.catalyst + (ai.technical ? ' — ' + ai.technical : '') : '')
    );
  }
  lines.push('', 'Live Dashboard: ' + dashboardUrl);
  return lines.join('\n');
}
