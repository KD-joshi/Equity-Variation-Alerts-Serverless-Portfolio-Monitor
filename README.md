# Equity Variation Alerts — Serverless Portfolio Monitor + Resilient Gemini AI

A zero-cost, zero-server daily equity monitoring pipeline built on **Google Sheets (`GOOGLEFINANCE`)**, **Google Apps Script (V8)**, **parallel Google News RSS**, and the **Gemini API Free Tier**.

Every trading day (skipping weekends and NSE holidays), the pipeline scans a portfolio of Indian NSE/BSE equities against price-tiered variation thresholds, enriches flagged movers with 7-day news catalysts and priority triage via Gemini, and delivers an HTML alert digest sorted from **biggest percentage losers to biggest gainers**.

---

## Architecture

```
Google Sheet (Equity -> Live Equity Feed via GOOGLEFINANCE -> Live Variation Dashboard)
                                │
                                ▼ (Time-driven trigger, Mon-Fri ~12:30 PM IST)
                   Google Apps Script (src/Code.gs)
                                │
        ┌───────────────────────┴───────────────────────┐
        ▼                                               ▼
Deterministic Filter Engine                   Bounded AI Enrichment (Fail-Open)
- 5-tier LTP variation rules                  - Parallel UrlFetchApp.fetchAll() -> Google News RSS (when:7d)
- Losers -> Gainers sort                      - Weekly model auto-discovery + fastest-first fallback chain
- Intraday 52W range clamp                    - Schema-constrained JSON (responseJsonSchema)
        │                                     - Model-aware thinkingConfig (MINIMAL vs LOW)
        │                                     - 3-tier HTTP 400 degradation + 2-min hard time budget
        └───────────────────────┬───────────────────────┘
                                ▼
                   Gmail HTML + Plain-Text Digest
           (Always delivers — even if AI or RSS fails)
```

---

## Key Engineering Decisions

### 1. Price-Tiered Variation Filtering (Reducing Penny-Stock Noise)
A flat percentage threshold either floods alerts with sub-₹50 micro-caps oscillating ±3% or misses meaningful moves in large-cap ₹2,000+ stocks. Both the Google Sheet and Apps Script enforce identical 5-tier rules:

| Last Traded Price (LTP) | Daily Variation Threshold |
| :--- | :---: |
| `< ₹50` | `≥ 10%` |
| `₹50 – ₹200` | `≥ 5%` |
| `₹200 – ₹500` | `≥ 4%` |
| `₹500 – ₹2,000` | `≥ 3%` |
| `≥ ₹2,000` | `≥ 2%` |

Both the email table and the live spreadsheet dashboard sort ascending by daily percentage change (**biggest % losers first → highest % gainers last**) so downside risk is always visible at the top.

### 2. Zero-Cost Live News Without Paid Search Grounding
Gemini's built-in Google Search Grounding is unavailable on the Free Tier for newer Gemini 3+/4 models. Instead, the script fetches **Google News RSS** filtered to the last 7 days (`when:7d`) using **`UrlFetchApp.fetchAll()`** in parallel (~1–2 seconds total for 15 stocks) and injects only the truncated top 3 headlines per stock into a single batched Gemini prompt.

### 3. Production LLM Reliability & Latency Engineering
Running LLM calls inside Google Apps Script's **6-minute hard execution limit** requires defensive design:
- **Model-aware `thinkingConfig` routing**: Sends `thinkingLevel: 'MINIMAL'` (with `includeThoughts: false`) only to models that officially support it (`gemini-helium`, `gemini-3.5-flash-lite`, `gemini-3.6-flash`, `gemini-3.1-flash-lite`), and `thinkingLevel: 'LOW'` to models where `MINIMAL` returns HTTP `400` (`gemini-3.8-flash`, `gemini-4-hydrogen`).
- **Fastest-first fallback ladder**: Retries the primary model once after 3s on transient `HTTP 503`/`429`, then steps through `gemini-helium → gemini-3.5-flash-lite → gemini-3.6-flash → gemini-3.8-flash → gemini-4-hydrogen`.
- **Weekly model auto-discovery**: Queries `v1beta/models` every 7 days (cached in `PropertiesService`) to prevent silent breakage when models deprecate, while supporting an optional manual `GEMINI_MODEL` pin.
- **3-tier `HTTP 400` payload degradation**: If a future model rejects `thinkingConfig` or `responseJsonSchema`, the script automatically retries with `responseMimeType: 'application/json'`, and if needed falls back to the bare `{ contents }` contract.
- **Grammar-constrained JSON + control-character sanitizer**: Uses `responseJsonSchema` at decode time, filters out any `part.thought` blocks, and sanitizes raw control characters (`0x00–0x1F`) inside string literals before `JSON.parse()`.
- **Hard 2-minute AI time budget & fail-open delivery**: Tracks elapsed time from script start. If AI hits the 2-minute ceiling or fails for any reason (missing key, `401`/`403` fail-fast, quota exhaustion), the script immediately sends the deterministic HTML variation table with a one-line footer note.

### 4. Typical Runtime Profile
| Phase | Duration |
| :--- | :---: |
| Sheet read & 5-tier filter (~130 equities) | `~0.5 – 0.9s` |
| Parallel Google News RSS (`fetchAll`, 10–15 stocks) | `~0.7 – 1.5s` |
| Single batched `gemini-helium` (`MINIMAL` thinking) | `~6 – 12s` |
| HTML render & `MailApp.sendEmail()` | `~0.2s` |
| **Total end-to-end runtime** | **~8 – 15s** |

---

## Repository Structure

```text
.
├── src/
│   ├── Code.gs                 # Complete Apps Script automation (zero external dependencies)
│   └── appsscript.json         # Apps Script V8 manifest with least-privilege OAuth scopes
├── docs/
│   └── sheet-setup.md          # Exact GOOGLEFINANCE & SORT(FILTER(...)) formulas for the Sheet
├── examples/
│   └── sample_equities.csv     # Sample public NSE/BSE tickers spanning all 5 LTP tiers
├── .gitignore
├── LICENSE                     # MIT
└── README.md
```

---

## Quickstart (5 Minutes)

1. **Set up the Google Sheet**
   - Import `examples/sample_equities.csv` into a tab named `Equity` (or use your own portfolio following the same columns).
   - Follow [`docs/sheet-setup.md`](docs/sheet-setup.md) to create `Live Equity Feed` and `Live Variation Dashboard`.
2. **Add the Apps Script**
   - In your Google Sheet, open **Extensions → Apps Script**.
   - Paste `src/Code.gs` into `Code.gs` and click **Save**.
3. **Configure Script Properties**
   - Open **Project Settings** (gear icon) → **Script Properties** and add:
     - `RECIPIENT_EMAIL`: Destination email address (required)
     - `GEMINI_API_KEY`: Free API key from [Google AI Studio](https://aistudio.google.com/apikey) (optional — omit for non-AI mode)
     - `GEMINI_MODEL`: Optional model pin (e.g., `gemini-helium`)
4. **Test & Schedule**
   - Select `testRunNow` from the editor toolbar and click **Run** (approve OAuth permissions once).
   - Select `setupDailyTrigger` and click **Run** to install the daily weekday trigger (~12:30 PM IST).

---

## Customization

- **Change schedule time**: Edit `CONFIG.TRIGGER_HOUR` and `CONFIG.TRIGGER_NEAR_MINUTE` (valid `nearMinute` values: `0`, `15`, `30`, `45`), then re-run `setupDailyTrigger`.
- **Adjust thresholds**: Update `CONFIG.VARIATION_TIERS` in `src/Code.gs` and the matching formula in `Live Equity Feed` columns `I:J`.
- **Update market holidays**: Replace `CONFIG.MARKET_HOLIDAYS` annually with the NSE holiday calendar.
- **Deeper AI synthesis**: Change `thinkingLevel: 'MINIMAL'` to `'LOW'` in `invokeSingleModel_` for richer narrative synthesis (~15–30s runtime).

---

## License

MIT — see [`LICENSE`](LICENSE).
