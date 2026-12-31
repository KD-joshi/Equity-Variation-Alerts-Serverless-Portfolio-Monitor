# Google Sheet Setup Guide

This project uses three tabs in a single Google Sheet:

1. **`Equity`** — Your master list of active equities (import `examples/sample_equities.csv` to start).
2. **`Live Equity Feed`** — Formula-driven live quote engine (`GOOGLEFINANCE` + 5-tier variation rules).
3. **`Live Variation Dashboard`** — First tab (landing view) showing KPI cards and a live `SORT(FILTER(...))` table of flagged movers.

---

## 1. `Equity` Tab Columns (`A:P`)

| Col | Header | Example |
| :-: | :--- | :--- |
| A | ISIN | `INE009A01021` |
| B | Security Name | `INFOSYS LIMITED` |
| C | Ticker | `NSE:INFY` (or `BSE:500285`) |
| D | Status | `Active` |
| E | Last Price (₹) | `1550.00` (baseline fallback) |
| F | 52W High (₹) | `1990.00` (fallback) |
| G | 52W Low (₹) | `1358.00` (fallback) |
| H | Market Cap (₹ Cr) | `643000` |
| I | P/E Ratio | `24.1` |
| J | EPS (₹) | `64.3` |
| K | Dividend Yield (%) | `2.6%` |
| L | P/B Ratio | `7.2` |
| M | ROE (%) | `31.8%` *(stored as decimal `0.318`)* |
| N | ROCE (%) | `40.1%` |
| O | Debt-to-Equity | `0.09` |
| P | Source URL | `https://www.screener.in/company/INFY/consolidated/` |

---

## 2. `Live Equity Feed` Tab Formulas (Row 2 — fill down to last equity row)

> **BSE Ticker Normalization**: Google Sheets' `GOOGLEFINANCE()` uses the `BOM:` prefix for Bombay Stock Exchange symbols rather than `BSE:`. The formulas below normalize `BSE:` → `BOM:` automatically.

| Col | Header | Formula (Row 2) |
| :-: | :--- | :--- |
| A | ISIN | `=Equity!A2` |
| B | Security Name | `=Equity!B2` |
| C | Ticker | `=Equity!C2` |
| D | Status | `=Equity!D2` |
| E | Sheet Baseline Price | `=Equity!E2` |
| F | Live Price | `=IF(D2="Active", IFERROR(GOOGLEFINANCE(SUBSTITUTE(C2,"BSE:","BOM:"),"price"), E2), "")` |
| G | Prev Close | `=IF(D2="Active", IFERROR(GOOGLEFINANCE(SUBSTITUTE(C2,"BSE:","BOM:"),"closeyest"), ""), "")` |
| H | Daily Change % | `=IF(D2="Active", IFERROR(GOOGLEFINANCE(SUBSTITUTE(C2,"BSE:","BOM:"),"changepct")/100, ""), "")` |
| I | Price Tier | `=IF(ISNUMBER(F2), IF(F2<50, "<₹50 (≥10%)", IF(F2<200, "₹50–₹200 (≥5%)", IF(F2<500, "₹200–₹500 (≥4%)", IF(F2<2000, "₹500–₹2000 (≥3%)", "≥₹2000 (≥2%)")))), "N/A")` |
| J | Threshold | `=IF(ISNUMBER(F2), IF(F2<50, 0.10, IF(F2<200, 0.05, IF(F2<500, 0.04, IF(F2<2000, 0.03, 0.02)))), "")` |
| K | Flagged | `=IF(AND(D2="Active", ISNUMBER(H2), ISNUMBER(J2), ABS(H2)>=J2), "ALERT", "OK")` |
| L | 52W High | `=IFERROR(GOOGLEFINANCE(SUBSTITUTE(C2,"BSE:","BOM:"),"high52"), Equity!F2)` |
| M | 52W Low | `=IFERROR(GOOGLEFINANCE(SUBSTITUTE(C2,"BSE:","BOM:"),"low52"), Equity!G2)` |
| N | Market Cap Cr | `=Equity!H2` |
| O | P/E Ratio | `=Equity!I2` |
| P | ROE % | `=Equity!M2` |
| Q | Source URL | `=Equity!P2` |

---

## 3. `Live Variation Dashboard` Tab Formulas

### KPI Cards (assuming rows `2:200` in `Live Equity Feed`)
- **Total Equities**: `=COUNTA('Live Equity Feed'!A2:A200)`
- **Active Tracked**: `=COUNTIF('Live Equity Feed'!D2:D200,"Active")`
- **Flagged Today**: `=COUNTIF('Live Equity Feed'!K2:K200,"ALERT")`
- **Flagged Losers**: `=COUNTIFS('Live Equity Feed'!K2:K200,"ALERT",'Live Equity Feed'!H2:H200,"<0")`
- **Flagged Gainers**: `=COUNTIFS('Live Equity Feed'!K2:K200,"ALERT",'Live Equity Feed'!H2:H200,">=0")`

### Sorted Flagged Movers Table (Biggest Losers → Biggest Gainers)
Place headers in row 11 (`Security Name`, `Ticker`, `Live Price (₹)`, `Daily Change %`, `Price Tier`, `52W High (₹)`, `52W Low (₹)`, `Market Cap (₹ Cr)`, `P/E Ratio`, `Source URL`), and put this single dynamic formula in `B12`:

```excel
=IFERROR(
  SORT(
    FILTER(
      {'Live Equity Feed'!B2:C200, 'Live Equity Feed'!F2:F200, 'Live Equity Feed'!H2:I200, 'Live Equity Feed'!L2:O200, 'Live Equity Feed'!Q2:Q200},
      'Live Equity Feed'!K2:K200="ALERT"
    ),
    4,
    TRUE
  ),
  "No equities currently exceed the daily variation thresholds"
)
```

---

## 4. Access-Controlled Sharing
Set Google Sheet sharing to **Restricted** so anyone you share the link with must request approval from you on first visit.
