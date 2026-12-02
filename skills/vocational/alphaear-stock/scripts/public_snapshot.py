#!/usr/bin/env python3
"""Read bounded public filing indexes or historical price observations, without credentials."""

import argparse
import datetime as dt
import json
import math
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

MAX_BYTES = 4 * 1024 * 1024
FILING_FORMS = {"10-K", "10-Q", "20-F", "40-F", "6-K", "8-K"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def decode(raw):
    if len(raw) > MAX_BYTES:
        raise ValueError("source_too_large")
    return json.loads(raw)


def get_json(url, user_agent):
    # Do not send a local browser's cookies or credentials to the public source.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(url, headers={"User-Agent": user_agent, "Accept": "application/json"})
    with opener.open(request, timeout=10) as response:
        if response.headers.get_content_type() != "application/json":
            raise ValueError("non_json_response")
        return decode(response.read(MAX_BYTES + 1))


def iso_day(value):
    return dt.date.fromisoformat(value).isoformat()


def quote(payload, ticker):
    chart = payload["chart"]
    if chart.get("error") or len(chart.get("result") or []) != 1:
        raise ValueError("missing_public_quote")
    item = chart["result"][0]
    meta = item["meta"]
    if meta.get("symbol") != ticker or not meta.get("currency") or not meta.get("exchangeName"):
        raise ValueError("quote_identity_mismatch")
    if meta.get("dataGranularity") != "1d":
        raise ValueError("quote_granularity_mismatch")
    blocks = item["indicators"]["quote"]
    if len(blocks) != 1:
        raise ValueError("ambiguous_price_series")
    timestamps = item["timestamp"]
    close = blocks[0]["close"]
    if len(timestamps) != len(close):
        raise ValueError("quote_series_misaligned")
    rows = []
    keep = sorted(zip(timestamps, close))
    for epoch, value in keep:
        if type(epoch) is not int:
            raise ValueError("invalid_quote_time")
        if value is None:
            continue
        if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
            raise ValueError("invalid_quote_close")
        rows.append({"timeUtc": dt.datetime.fromtimestamp(epoch, dt.timezone.utc).isoformat(),
                     "providerClose": value})
    if not rows:
        raise ValueError("no_usable_price")
    if len({r["timeUtc"] for r in rows}) != len(rows):
        raise ValueError("duplicate_quote_time")
    return {"symbol": ticker, "exchange": meta["exchangeName"], "currency": meta["currency"],
            "exchangeTimezone": meta.get("exchangeTimezoneName"), "interval": "1d", "series": rows[-5:],
            "limitations": ["Provider daily observations may be delayed or still forming.",
                            "These closes are not an order quote or verified adjusted return."]}


def filings(payload, cik):
    if str(payload["cik"]).zfill(10) != cik or not isinstance(payload.get("name"), str):
        raise ValueError("filing_identity_mismatch")
    recent = payload["filings"]["recent"]
    names = ("form", "accessionNumber", "filingDate", "reportDate", "primaryDocument")
    columns = [recent[name] for name in names]
    if len({len(column) for column in columns}) != 1:
        raise ValueError("filings_misaligned")
    rows = []
    for form, accession, filed, reported, document in zip(*columns):
        if form.removesuffix("/A") not in FILING_FORMS:
            continue
        if not re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession):
            raise ValueError("invalid_accession")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,179}", document):
            continue
        archive = "https://www.sec.gov/Archives/edgar/data"
        rows.append({"form": form, "accession": accession,
                     "filedDate": iso_day(filed), "reportDate": iso_day(reported) if reported else None,
                     "documentUrl": f"{archive}/{int(cik)}/{accession.replace('-', '')}/{document}"})
    rows.sort(key=lambda row: (row["filedDate"], row["accession"]), reverse=True)
    if not rows:
        raise ValueError("no_supported_filings")
    return {"company": payload["name"], "cik": cik, "filings": rows[:12],
            "limitations": ["Filing index only. Open the original filing and notes for financial claims."]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=("quote", "filings"))
    parser.add_argument("identity", help="Verified provider symbol or SEC CIK")
    parser.add_argument("--input-json", type=Path, help="Use a locally saved response without network")
    parser.add_argument("--sec-user-agent", help="Authorized organization and contact required for live EDGAR")
    args = parser.parse_args()
    identity = args.identity.upper()
    if args.kind == "filings":
        if not re.fullmatch(r"[0-9]{1,10}", identity) or int(identity) == 0:
            parser.error("filings requires a verified SEC CIK")
        identity = identity.zfill(10)
        if not args.input_json and (
            not args.sec_user_agent or len(args.sec_user_agent) > 240
            or any(ord(c) < 32 or ord(c) > 126 for c in args.sec_user_agent)
        ):
            parser.error("live EDGAR requires an authorized organization/contact user agent")
        source = f"https://data.sec.gov/submissions/CIK{identity}.json"
        transform = filings
    else:
        if not re.fullmatch(r"[A-Z0-9^=][A-Z0-9.^=\-]{0,24}", identity):
            parser.error("quote requires a verified symbol for this provider")
        symbol = urllib.parse.quote(identity, safe="")
        source = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?range=5d&interval=1d"
        transform = quote
    receipt = {"source": None if args.input_json else source,
               "retrievedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
               "inputMode": "local-response" if args.input_json else "public-endpoint"}
    if args.input_json:
        receipt["expectedPublicEndpoint"] = source
    try:
        if args.input_json:
            with args.input_json.open("rb") as file:
                payload = decode(file.read(MAX_BYTES + 1))
        else:
            payload = get_json(source, args.sec_user_agent if args.kind == "filings" else "AllRice-AlphaEar/1.0")
        receipt.update(status="available", data=transform(payload, identity))
    except urllib.error.HTTPError as exc:
        receipt.update(status="unavailable", httpStatus=exc.code)
    except (OSError, ValueError, KeyError, TypeError, OverflowError) as exc:
        receipt.update(status="unavailable", reason=type(exc).__name__)
    print(json.dumps(receipt, ensure_ascii=False, indent=2))
    return 0 if receipt["status"] == "available" else 1


if __name__ == "__main__":
    sys.exit(main())
