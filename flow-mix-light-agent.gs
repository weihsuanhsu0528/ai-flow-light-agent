/**
 * AiFlow_AI-RSS 每日穩定執行版（混合型架構：確定性流程 + 輕量 Agent 評估與補背景）
 *
 * 主要調整：
 * 1. 設定單日處理新文章上限（MAX_ITEMS_PER_RUN），剩餘文章留待隔天處理，不寫入 queriedUrls。
 * 2. 將「評估 + 結構化摘要」合併為單次 Gemini API 呼叫，降低請求量與 Token 消耗。
 * 3. 對 HTTP 429 / 503 加入指數退避重試，並加上短暫呼叫間隔。
 * 4. 保留 dailyAiNewsDigest() 作為觸發條件入口，並印出完整執行統計。
 */

const AGENT_APP_CONFIG = {
  RSS_URLS: [
      // 請填入你的 RSS 訂閱網址，或改由指令碼屬性讀取
      // e.g. 若使用預設佔位網址，提醒先替換
      'https://www.google.com/alerts/feeds/<YOUR_USER_ID>/<YOUR_FEED_ID>',
    ],
  SHEET_NAME: 'queriedUrls',
  MAX_SENT_URLS: 200,
  MAX_ITEMS_PER_RUN: 10,        // 單日最多處理 10 篇新文章，超過的留待隔天
  CALL_DELAY_MS: 800,           // 每次 API 呼叫後短暫間隔，減少突發 429
  RETRY_MAX_ATTEMPTS: 2,        // 遇到 429 / 503 最多重試 2 次
  RETRY_BASE_DELAY_MS: 1500,    // 重試基礎等待時間（毫秒）
  TIME_BUDGET_MS: 240 * 1000,   // 4 分鐘時間預算（保留緩衝避免 6 分鐘逾時）
  MAX_SEARCH_PER_RUN: 5,        // 單次執行最多補查幾篇背景
  MAX_SEARCH_RESULTS: 3,        // 每次搜尋最多取前 3 筆
  MAX_SNIPPET_CHARS: 220,       // 每則搜尋摘要最多 220 字
  MAX_TOTAL_SEARCH_CHARS: 900,  // 單篇補充背景總字數上限 900 字
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  SEARCH_ENDPOINT: 'https://api.tavily.com/search',
  SEARCH_DEPTH: 'basic',
  USER_INTERESTS: [
    'AI Agent 架構、系統設計、自動化測試、開發者工具與工程實務。',
    '偏好有具體技術細節、架構取捨或實務價值的內容；對純行銷公關或無技術細節的動態較低度關注。',
  ].join('\n'),
};

/**
 * 保留既有排程函式名稱，直接導向主流程
 */
function dailyAiNewsDigest() {
  return runAiRssDigestAgent();
}

/**
 * 主進入點：排程定時觸發或手動執行此函式
 */
function runAiRssDigestAgent() {
  const startTime = Date.now();
  const recipientEmail = Session.getEffectiveUser().getEmail() || Session.getActiveUser().getEmail();
  const props = PropertiesService.getScriptProperties();
  const geminiApiKey = (props.getProperty('GEMINI_API_KEY') || '').trim();
  const tavilyApiKey = (props.getProperty('TAVILY_API_KEY') || '').trim();
  const sheetId = (props.getProperty('SHEET_ID') || '').trim();

  if (!geminiApiKey) {
    throw new Error('缺少指令碼屬性 GEMINI_API_KEY，請先至「專案設定 → 指令碼屬性」設定。');
  }

  const stats = {
    fetched: 0,
    newItems: 0,
    processedCount: 0,
    remaining: 0,
    searched: 0,
    fallbacks: 0,
    timedOut: false,
  };

  // 1. 讀取既有已記錄網址（Set 比對）
  const existingRows = loadSentUrlRows_(sheetId, AGENT_APP_CONFIG.SHEET_NAME);
  const seenUrlSet = new Set(
    existingRows
      .map((r) => normalizeUrl_(r[0]))
      .filter(Boolean)
  );

  // 2. 抓取 RSS 與過濾未處理網址
  const rawFeedItems = fetchAllRssItems_(AGENT_APP_CONFIG.RSS_URLS);
  stats.fetched = rawFeedItems.length;

  const batchSeenSet = new Set();
  const allNewItems = [];
  for (const item of rawFeedItems) {
    const normUrl = normalizeUrl_(item.link);
    if (!normUrl) continue;
    if (!seenUrlSet.has(normUrl) && !batchSeenSet.has(normUrl)) {
      batchSeenSet.add(normUrl);
      allNewItems.push({
        ...item,
        normalizedLink: normUrl,
      });
    }
  }
  stats.newItems = allNewItems.length;

  if (allNewItems.length === 0) {
    Logger.log(`沒有新的未讀文章，本次略過寄信。${JSON.stringify(stats)}`);
    return;
  }

  // 3. 套用單日處理上限，剩餘文章留待隔天處理（不寫入 queriedUrls）
  const targetItems = allNewItems.slice(0, AGENT_APP_CONFIG.MAX_ITEMS_PER_RUN);
  stats.remaining = Math.max(0, allNewItems.length - targetItems.length);

  const digestItems = [];
  const newlyProcessedItems = [];

  for (const item of targetItems) {
    const elapsed = Date.now() - startTime;

    if (elapsed >= AGENT_APP_CONFIG.TIME_BUDGET_MS) {
      stats.timedOut = true;
      stats.fallbacks += 1;
      digestItems.push(buildFallbackDigestItem_(item, '已達執行時間上限，改用原始 RSS 資訊'));
      newlyProcessedItems.push(item);
      continue;
    }

    const canSearchMore = Boolean(tavilyApiKey) && stats.searched < AGENT_APP_CONFIG.MAX_SEARCH_PER_RUN;
    const processed = processSingleArticleCombined_(item, {
      geminiApiKey,
      tavilyApiKey,
      canSearchMore,
      stats,
    });

    digestItems.push(processed);
    newlyProcessedItems.push(item);
    stats.processedCount += 1;
  }

  // 4. 寄送每日摘要信
  if (recipientEmail && digestItems.length > 0) {
    sendDailyDigestEmail_(recipientEmail, digestItems, stats);
  } else {
    Logger.log('無法取得收件者 Email 或無可寄送項目，略過寄信。');
  }

  // 5. 僅更新本輪實際處理的文章至 queriedUrls（保留最新 MAX_SENT_URLS 筆）
  saveNewSentUrlsToSheet_(
    sheetId,
    AGENT_APP_CONFIG.SHEET_NAME,
    existingRows,
    newlyProcessedItems,
    AGENT_APP_CONFIG.MAX_SENT_URLS
  );

  Logger.log(`執行完成：${JSON.stringify(stats)}`);
}

/**
 * 單篇文章處理：單次呼叫完成評估與摘要，若 need_search 為 true 再補查背景並更新摘要
 */
function processSingleArticleCombined_(item, ctx) {
  const { geminiApiKey, tavilyApiKey, canSearchMore, stats } = ctx;

  try {
    const initial = analyzeAndSummarizeOnce_(item, geminiApiKey, canSearchMore, '');

    if (initial.depth === 'skip' && initial.relevance_score <= 2) {
      return {
        title: item.title,
        link: item.link,
        score: initial.relevance_score,
        depth: initial.depth,
        searched: false,
        summary: initial.summary || [
          `- 重點摘要：${cleanHtmlText_(item.snippet) || '無詳細摘要'}`,
          '- 延伸脈絡：無額外補充',
          '- 關注理由：相關度較低或資訊量有限，建議快速略過。',
        ].join('\n'),
      };
    }

    if (initial.need_search && initial.search_query && canSearchMore && tavilyApiKey) {
      stats.searched += 1;
      const extraContext = searchBackgroundContext_(initial.search_query, tavilyApiKey);
      if (extraContext) {
        const enriched = analyzeAndSummarizeOnce_(item, geminiApiKey, false, extraContext);
        return {
          title: item.title,
          link: item.link,
          score: enriched.relevance_score,
          depth: enriched.depth,
          searched: true,
          summary: enriched.summary,
        };
      }
    }

    return {
      title: item.title,
      link: item.link,
      score: initial.relevance_score,
      depth: initial.depth,
      searched: false,
      summary: initial.summary,
    };
  } catch (err) {
    Logger.log(`文章處理失敗 [${item.title}]：${err.message}`);
    stats.fallbacks += 1;
    return buildFallbackDigestItem_(item, 'AI 摘要暫時失敗，顯示原始 RSS 摘要');
  }
}

function buildFallbackDigestItem_(item, reason) {
  const cleanSnippet = cleanHtmlText_(item.snippet) || '（無 RSS 摘要內容）';
  return {
    title: item.title,
    link: item.link,
    score: 3,
    depth: 'brief',
    searched: false,
    summary: [
      `- 重點摘要：${cleanSnippet}`,
      '- 延伸脈絡：無額外補充',
      `- 關注理由：${reason}`,
    ].join('\n'),
  };
}

/**
 * 單次 Gemini API 呼叫同時產出評估結果與結構化摘要。
 * 若模型回傳的 summary 為空，會自動以 RSS 摘要補齊三行預設內容，避免整篇誤進 Fallback。
 */
function analyzeAndSummarizeOnce_(item, apiKey, canSearchMore, extraContext) {
  const systemPrompt = [
    '你是一位面向軟體與系統工程師的技術新聞策展與摘要編輯。',
    '請根據「使用者興趣偏好」、「本輪搜尋額度限制」與「補充背景資料」，評估單則新聞並以繁體中文輸出結構化摘要。',
    '嚴格遵守：',
    '1. 只依據提供的標題、連結、RSS 摘要與補充背景判斷，不可自行腦補未提及的事實；去除公關誇飾語。',
    '2. relevance_score 為 1-5 整數（5：高度相關且具重大架構/技術/實務價值；4：相關且具脈絡；3：一般動態；1-2：低相關或資訊不足）。',
    '3. depth 為 "deep_dive"、"brief" 或 "skip"。',
    '4. 只有當 RSS 片段資訊不足、出現陌生專有名詞/新工具/新事件且補查背景能明顯提升摘要品質，且 can_search_more 為 true 時，才將 need_search 設為 true，並提供 2-6 個詞的精簡 search_query；否則 need_search 設為 false、search_query 設為 ""。',
    '5. summary 必須嚴格使用以下三行格式（以換行 \\n 分隔）：',
    '   - 重點摘要：...',
    '   - 延伸脈絡：...（若無補充背景，請寫「無額外補充」）',
    '   - 關注理由：...',
    '6. 僅輸出合法 JSON，不要包含多餘說明。',
  ].join('\n');

  const cleanSnippet = cleanHtmlText_(item.snippet) || '無詳細 RSS 摘要';

  const userPrompt = [
    '【使用者興趣偏好】',
    AGENT_APP_CONFIG.USER_INTERESTS,
    '',
    '【本輪執行限制】',
    `can_search_more: ${canSearchMore ? 'true' : 'false'}`,
    '',
    '【待處理新聞】',
    `- 標題：${item.title}`,
    `- 連結：${item.link}`,
    `- RSS 摘要：${cleanSnippet}`,
    '',
    '【補充背景資料】',
    extraContext || '無（僅使用 RSS 原始資訊）',
    '',
    '【輸出 JSON 格式】',
    '{"relevance_score":3,"depth":"brief","need_search":false,"search_query":"","summary":"- 重點摘要：依據 RSS 摘要整理重點\\n- 延伸脈絡：無額外補充\\n- 關注理由：簡述值得留意或略過的原因"}',
  ].join('\n');

  const rawJson = callGeminiApi_(apiKey, AGENT_APP_CONFIG.GEMINI_MODEL, systemPrompt, userPrompt, {
    temperature: 0.25,
    responseMimeType: 'application/json',
  });

  const parsed = JSON.parse(stripCodeFence_(rawJson));
  const score = Math.min(5, Math.max(1, parseInt(parsed.relevance_score, 10) || 3));
  const depth = ['skip', 'brief', 'deep_dive'].includes(parsed.depth) ? parsed.depth : 'brief';
  const needSearch = Boolean(parsed.need_search) && canSearchMore;
  const searchQuery = needSearch ? normalizeSearchQuery_(parsed.search_query) : '';

  const rawSummary = String(parsed.summary || '').trim();
  const contextLine = extraContext ? '已帶入外部搜尋背景，詳見重點整理' : '無額外補充';
  const summaryText =
    rawSummary ||
    [
      `- 重點摘要：${cleanSnippet}`,
      `- 延伸脈絡：${contextLine}`,
      '- 關注理由：模型未額外填寫 summary 欄位，已自動帶入原始 RSS 摘要。',
    ].join('\n');

  if (!rawSummary) {
    Logger.log(`模型回傳的 summary 為空，已自動補齊預設摘要 [${item.title}]`);
  }

  return {
    relevance_score: score,
    depth,
    need_search: needSearch && Boolean(searchQuery),
    search_query: searchQuery,
    summary: summaryText,
  };
}

/**
 * 外部搜尋補背景：呼叫 Tavily API -> 清洗與裁剪長度
 */
function searchBackgroundContext_(query, apiKey) {
  const cleanQuery = normalizeSearchQuery_(query);
  if (!cleanQuery || !apiKey) return '';

  try {
    const payload = {
      api_key: apiKey,
      query: cleanQuery,
      search_depth: AGENT_APP_CONFIG.SEARCH_DEPTH,
      max_results: AGENT_APP_CONFIG.MAX_SEARCH_RESULTS + 2,
      include_answer: false,
      include_raw_content: false,
    };

    const res = fetchWithRetry_(
      AGENT_APP_CONFIG.SEARCH_ENDPOINT,
      {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify(payload),
        muteHttpExceptions: true,
      },
      AGENT_APP_CONFIG.RETRY_MAX_ATTEMPTS,
      AGENT_APP_CONFIG.RETRY_BASE_DELAY_MS
    );

    if (AGENT_APP_CONFIG.CALL_DELAY_MS > 0) {
      Utilities.sleep(AGENT_APP_CONFIG.CALL_DELAY_MS);
    }

    const code = res.getResponseCode();
    const body = res.getContentText();
    if (code < 200 || code >= 300) {
      throw new Error(`Search API HTTP ${code}: ${body.slice(0, 200)}`);
    }

    const data = JSON.parse(body);
    const results = Array.isArray(data.results) ? data.results : [];
    return formatAndTrimSearchResults_(
      results,
      AGENT_APP_CONFIG.MAX_SEARCH_RESULTS,
      AGENT_APP_CONFIG.MAX_SNIPPET_CHARS,
      AGENT_APP_CONFIG.MAX_TOTAL_SEARCH_CHARS
    );
  } catch (err) {
    Logger.log(`搜尋補背景失敗 [${cleanQuery}]：${err.message}`);
    return '';
  }
}

function formatAndTrimSearchResults_(results, maxResults, maxSnippetChars, maxTotalChars) {
  const blocks = [];
  let totalChars = 0;

  for (const r of results) {
    if (blocks.length >= maxResults) break;

    const title = cleanHtmlText_(r.title || '').slice(0, 80);
    const snippet = cleanHtmlText_(r.content || r.snippet || '');
    if (!snippet) continue;

    const clippedSnippet =
      snippet.length > maxSnippetChars
        ? `${snippet.slice(0, maxSnippetChars).trim()}…`
        : snippet;

    const line = `- ${title || '補充資料'}：${clippedSnippet}`;
    if (totalChars + line.length > maxTotalChars && blocks.length > 0) {
      break;
    }

    const finalLine =
      line.length > maxTotalChars ? `${line.slice(0, maxTotalChars).trim()}…` : line;

    blocks.push(finalLine);
    totalChars += finalLine.length + 1;
  }

  return blocks.join('\n');
}

function normalizeSearchQuery_(rawQuery) {
  if (!rawQuery) return '';
  return String(rawQuery)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s._+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

/**
 * 呼叫 Gemini generateContent API（含 429 / 503 重試與呼叫間隔）
 */
function callGeminiApi_(apiKey, model, systemPrompt, userPrompt, genConfig) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    systemInstruction: {
      parts: [{ text: systemPrompt }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }],
      },
    ],
    generationConfig: genConfig || { temperature: 0.25 },
  };

  const res = fetchWithRetry_(
    url,
    {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    },
    AGENT_APP_CONFIG.RETRY_MAX_ATTEMPTS,
    AGENT_APP_CONFIG.RETRY_BASE_DELAY_MS
  );

  if (AGENT_APP_CONFIG.CALL_DELAY_MS > 0) {
    Utilities.sleep(AGENT_APP_CONFIG.CALL_DELAY_MS);
  }

  const code = res.getResponseCode();
  const body = res.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error(`Gemini HTTP ${code}: ${body.slice(0, 300)}`);
  }

  const json = JSON.parse(body);
  const text =
    json?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('') || '';

  if (!text) {
    throw new Error('Gemini 回傳空內容');
  }
  return text;
}

/**
 * 遇到 HTTP 429 / 503 時進行指數退避重試
 */
function fetchWithRetry_(url, fetchOptions, maxAttempts, baseDelayMs) {
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = UrlFetchApp.fetch(url, fetchOptions);
    const code = res.getResponseCode();
    lastRes = res;

    if (code !== 429 && code !== 503) {
      return res;
    }

    if (attempt < maxAttempts) {
      const waitMs = baseDelayMs * attempt;
      Logger.log(`收到 HTTP ${code}，第 ${attempt} 次重試前等待 ${waitMs}ms...`);
      Utilities.sleep(waitMs);
    }
  }
  return lastRes;
}

function stripCodeFence_(text) {
  return String(text || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

/**
 * 抓取並解析 RSS / Atom feeds（正確支援 Atom 命名空間）
 */
function fetchAllRssItems_(feedUrls) {
  const results = [];
  const atomNs = XmlService.getNamespace('http://www.w3.org/2005/Atom');

  for (const feedUrl of feedUrls) {
    const cleanFeedUrl = String(feedUrl || '').trim();
    if (!cleanFeedUrl) continue;

    try {
      const resp = UrlFetchApp.fetch(cleanFeedUrl, {
        muteHttpExceptions: true,
        followRedirects: true,
      });
      if (resp.getResponseCode() < 200 || resp.getResponseCode() >= 300) {
        Logger.log(`RSS 請求失敗 [${cleanFeedUrl}] HTTP ${resp.getResponseCode()}`);
        continue;
      }

      const xmlText = resp.getContentText();
      const doc = XmlService.parse(xmlText);
      const root = doc.getRootElement();
      const rootNs = root.getNamespace();
      const isAtom =
        root.getName() === 'feed' ||
        (rootNs && rootNs.getURI() === 'http://www.w3.org/2005/Atom');

      if (isAtom) {
        const ns = rootNs && rootNs.getURI() ? rootNs : atomNs;
        const entries = root.getChildren('entry', ns);

        for (const entry of entries) {
          const title = cleanHtmlText_(entry.getChildText('title', ns) || '(無標題)');
          const linkEl = entry.getChild('link', ns);
          const hrefAttr = linkEl ? linkEl.getAttribute('href') : null;
          const link = hrefAttr
            ? String(hrefAttr.getValue() || '').trim()
            : String(entry.getChildText('link', ns) || '').trim();

          const snippet =
            entry.getChildText('content', ns) ||
            entry.getChildText('summary', ns) ||
            '';

          if (link) {
            results.push({ title, link, snippet });
          }
        }
        continue;
      }

      const channel = root.getChild('channel');
      const items = channel ? channel.getChildren('item') : root.getChildren('item');
      for (const entry of items) {
        const title = cleanHtmlText_(entry.getChildText('title') || '(無標題)');
        let link = (entry.getChildText('link') || '').trim();
        if (!link && entry.getChild('link')) {
          const hrefAttr = entry.getChild('link').getAttribute('href');
          if (hrefAttr) link = String(hrefAttr.getValue() || '').trim();
        }
        const snippet =
          entry.getChildText('description') ||
          entry.getChildText('summary') ||
          entry.getChildText('content') ||
          '';

        if (link) {
          results.push({ title, link, snippet });
        }
      }
    } catch (err) {
      Logger.log(`解析 RSS 失敗 [${cleanFeedUrl}]：${err.message}`);
    }
  }
  return results;
}

/**
 * 網址正規化：解開 Google 快訊導向參數並移除常見追蹤參數
 */
function normalizeUrl_(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';

  try {
    let target = trimmed;
    const urlObj = new URL(target);

    if (urlObj.hostname.endsWith('google.com') && urlObj.pathname === '/url') {
      const realUrl = urlObj.searchParams.get('url') || urlObj.searchParams.get('q');
      if (realUrl) target = realUrl;
    }

    const finalObj = new URL(target);
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid'].forEach(
      (param) => finalObj.searchParams.delete(param)
    );
    return finalObj.toString();
  } catch (_) {
    return trimmed;
  }
}

function cleanHtmlText_(htmlOrText) {
  return String(htmlOrText || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Google Sheets 讀寫（相容 A 欄 URL、B 欄 SavedAt，並保留最新 maxCount 筆）
 */
function openTargetSpreadsheet_(sheetId) {
  if (sheetId) {
    return SpreadsheetApp.openById(sheetId);
  }
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error('未設定 SHEET_ID 且目前沒有繫結的 Google 試算表。');
  }
  return active;
}

function getOrCreateQueriedUrlsSheet_(sheetId, sheetName) {
  const ss = openTargetSpreadsheet_(sheetId);
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.appendRow(['URL', 'SavedAt']);
    sheet.setFrozenRows(1);
  } else if (sheet.getLastRow() === 0) {
    sheet.appendRow(['URL', 'SavedAt']);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function loadSentUrlRows_(sheetId, sheetName) {
  const sheet = getOrCreateQueriedUrlsSheet_(sheetId, sheetName);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];

  return sheet
    .getRange(2, 1, lastRow - 1, 2)
    .getValues()
    .filter((row) => String(row[0] || '').trim() !== '');
}

function saveNewSentUrlsToSheet_(sheetId, sheetName, existingRows, newlyProcessedItems, maxSentUrls) {
  const sheet = getOrCreateQueriedUrlsSheet_(sheetId, sheetName);
  const nowStr = Utilities.formatDate(
    new Date(),
    Session.getScriptTimeZone() || 'Asia/Taipei',
    'yyyy-MM-dd HH:mm:ss'
  );

  const mapByNormUrl = new Map();

  for (const row of existingRows) {
    const rawUrl = String(row[0] || '').trim();
    const norm = normalizeUrl_(rawUrl);
    if (!norm) continue;
    if (!mapByNormUrl.has(norm)) {
      mapByNormUrl.set(norm, [rawUrl, row[1] || nowStr]);
    }
  }

  for (const item of newlyProcessedItems) {
    const norm = item.normalizedLink || normalizeUrl_(item.link);
    if (!norm) continue;
    if (!mapByNormUrl.has(norm)) {
      mapByNormUrl.set(norm, [item.link, nowStr]);
    }
  }

  const allRows = Array.from(mapByNormUrl.values());
  const trimmedRows = allRows.slice(-maxSentUrls);

  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, 2).clearContent();
  }
  if (trimmedRows.length > 0) {
    sheet.getRange(2, 1, trimmedRows.length, 2).setValues(trimmedRows);
  }
}

/**
 * 寄送每日摘要信
 */
function sendDailyDigestEmail_(recipientEmail, items, stats) {
  const dateStr = Utilities.formatDate(
    new Date(),
    Session.getScriptTimeZone() || 'Asia/Taipei',
    'yyyy-MM-dd'
  );
  const subject = `dailyAiNewsDigest - ${dateStr}（本輪 ${items.length} 則）`;

  const deepItems = items.filter((i) => i.depth === 'deep_dive' || i.score >= 4);
  const otherItems = items.filter((i) => !deepItems.includes(i));

  const renderSection = (title, list) => {
    if (list.length === 0) return '';
    const blocks = list
      .map((item) => {
        const badge = item.searched ? ' <em>[已補背景]</em>' : '';
        return [
          '<div style="margin-bottom:16px;">',
          `  <div><strong>[${item.score}/5] <a href="${escapeAttr_(item.link)}">${escapeHtml_(item.title)}</a></strong>${badge}</div>`,
          `  <div style="margin-top:4px;white-space:pre-line;">${escapeHtml_(item.summary)}</div>`,
          '</div>',
        ].join('\n');
      })
      .join('\n');
    return `<h3>${escapeHtml_(title)}</h3>\n${blocks}`;
  };

  const metaLine = [
    `日期：${dateStr}`,
    `新文章：${stats.newItems}`,
    `本輪處理：${stats.processedCount}`,
    stats.remaining > 0 ? `留待明日：${stats.remaining}` : '',
    `補背景搜尋：${stats.searched}`,
    `Fallback：${stats.fallbacks}`,
    stats.timedOut ? '<strong>已觸發時間保護</strong>' : '',
  ]
    .filter(Boolean)
    .join(' ｜ ');

  const htmlBody = [
    `<p>${metaLine}</p>`,
    renderSection('重點深讀', deepItems),
    renderSection('快速瀏覽', otherItems),
  ]
    .filter(Boolean)
    .join('<hr/>\n');

  const plainTextBody = items
    .map((i) => `[${i.score}/5] ${i.title}\n${i.link}\n${i.summary}\n`)
    .join('\n---\n\n');

  GmailApp.sendEmail(recipientEmail, subject, plainTextBody, { htmlBody });
}

function escapeHtml_(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr_(str) {
  return escapeHtml_(str).replace(/'/g, '&#39;');
}
