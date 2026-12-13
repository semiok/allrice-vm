---
name: office-xlsx
description: Read, create, and modify Excel workbooks (.xlsx), including cell values, formulas, formatting, and pandas analysis. Use when an Excel workbook is an input or deliverable.
---

# Excel workbooks

Follow the environment selected in the parent Office skill. For Bash, check the chosen interpreter and `openpyxl` in one capability probe. Include `pandas` in that probe only when needed.

Keep scripts, working files, and outputs in the task workspace. The runtime and skill directory are shared read-only resources. Save to a new workbook unless the user requests an in-place edit.

## Read and modify

Use `openpyxl` for existing XLSX workbooks and targeted cell or style changes. Load with `data_only=False` when formulas must survive. Inspect sheet names, the affected cell types, formulas, styles, merged ranges, and referenced ranges before editing. Check the saved file by reopening it, including unchanged content that the request requires preserving.

Use pandas for data analysis and transformations. A DataFrame is not the workbook: exporting it over an existing file can lose sheets, formulas, charts, and formatting. Write analysis results back to the intended ranges with openpyxl. `XlsxWriter` can create new workbooks, but cannot read or modify existing ones.

For a new workbook, write editable values, styles, and formulas directly. Prefer `Noto Sans CJK SC` for Chinese sheet content when confirmed available, or use the available open-source CJK family. Preserve fonts outside the requested edits.

```python
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font

workbook = Workbook()
sheet = workbook.active
sheet.title = "营收"
for row in [("季度", "营收"), ("Q1", 12), ("Q2", 18), ("合计", "=SUM(B2:B3)")]:
    sheet.append(row)
family = "Noto Sans CJK SC"  # Use the family confirmed by the environment check.
for row in sheet.iter_rows():
    for cell in row:
        cell.font = Font(name=family, bold=cell.row == 1)
sheet.column_dimensions["A"].width = 18
sheet.column_dimensions["B"].width = 18
workbook.save("report.xlsx")

saved = load_workbook("report.xlsx", data_only=False)
revenue = saved["营收"]
assert revenue["B4"].data_type == "f" and revenue["B4"].value == "=SUM(B2:B3)"
assert sum(revenue[key].value for key in ("B2", "B3")) == 30
saved.close()
```

Preserve numbers, dates, booleans, and identifiers as the intended cell types; formatting is not a type conversion. For modifications, load the existing file with `openpyxl.load_workbook("input.xlsx", data_only=False)`, change the requested ranges, and save a separate result. Avoid a DataFrame round trip when workbook features must survive.

Reopen with `data_only=False` and verify that requested formulas are stored as formulas and reference the right cells. Independently compute representative totals from the input data. Use an available authorized spreadsheet engine when a recalculated result is required, then reopen with `data_only=True` and compare recalculated values against the independent checks. Without such an engine, state that the formulas and inputs were verified and workbook recalculation is pending. Preserve the real formulas in the delivered workbook.

Do not rename `.xls`, `.xlsb`, encrypted files, or macro-enabled files to `.xlsx`. They need an appropriate supported operation. `keep_vba=True` can preserve VBA package content in an XLSM workflow, but does not execute or edit macros and does not guarantee every advanced workbook feature survives. Preserve the original and verify such requirements explicitly.

## Check and deliver

Run the shared checker with the selected Python executable; `<skill-directory>` is this loaded skill's resource base:

```text
<python> <skill-directory>/../scripts/check_office.py <workbook.xlsx> --out <checks.json>
```

It checks ZIP/XML integrity and internal relationships, and reports sheet names, populated-cell counts, and formula counts. Repeated `--contains TEXT` arguments check string cells and sheet names, and `--count N` checks sheet count. `--contains` excludes numeric cells and does not validate formula results; verify those separately with openpyxl. The checker does not calculate formulas or judge workbook appearance. Compare relevant values, types, formulas, styles, and totals with the task's source data.

If `render_document` is available and visual inspection is useful, call it on the final workbook without `pages` to prepare page 1 and learn `pageCount`. It checks the current main model's actual image capability; do not choose a second model. On `status: "skipped"`, complete structural and data checks and deliver the workbook, briefly stating that visual layout was not inspected. Otherwise call `read_image` on `pages[].imagePath` and request remaining pages in small batches. Check column widths, number formats, clipping, charts, and print areas; fix the workbook and review the affected pages again.

Rendered pages follow spreadsheet print settings, so a page is not necessarily a worksheet. Set appropriate print areas and scaling when a readable printed layout is requested. Review `warnings` such as missing fonts. LibreOffice preview conversion neither updates the original workbook's cached formulas nor certifies native Excel calculation or appearance. If rendering is unavailable or fails, preserve the usable workbook and report the inspection limit; ordinary cell edits do not require installing an external renderer.

Call `present({"files":[{"path":"report.xlsx"}]})` with the actual final workbook path. It exposes the current source file without copying or preserving its bytes, so keep that file in place and omit intermediate scripts and reports unless requested. If `present` is unavailable, use the session's supported file delivery method.
