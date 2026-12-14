---
name: office-docx
description: Create, read, edit, and check Word documents (.docx), including reports, letters, and formatted tables. Use when a DOCX file is an input or requested deliverable.
---

# Word documents

Use `python-docx` for DOCX creation and ordinary edits. Follow the environment selected in the parent Office skill. For Bash, check the chosen interpreter and `docx` in the same capability probe before writing. If the library is unavailable, provide a labeled text draft. Never assemble an OOXML package by hand or write relationship parts (`.rels`) with `ElementTree`. Save with `python-docx`, reopen the saved file, and run the structure check before delivery.

Keep source scripts, intermediate files, and final documents in the task workspace; the runtime and this skill directory are read-only resources. Use the user's requested language and preserve an existing document's design unless a redesign is requested.

## Create and edit

For existing files, inspect paragraphs, runs, tables, sections, headers, and footers before changing the affected content. Save to a new file unless the user requests an in-place edit. Replacing a paragraph's `.text` destroys its run formatting; change the relevant runs when formatting must survive. Reconstructing the whole document can lose features outside python-docx's supported editing API.

Use paragraph styles for headings and body text. For new Chinese documents prefer `Noto Sans CJK SC` when the renderer has it, or use a confirmed available open-source CJK family. Apply it to headings, body, captions and table text, including `w:eastAsia`. Keep headings and table titles with the following paragraph or table using `keep_with_next` (`w:keepNext`). Enable widow control, repeat header rows, and keep individual rows together when needed. Let long tables paginate and size them to the section, accounting for merged cells and nested tables.

The renderer can report declared fonts from template styles and numbering even when those styles are unused. For a new report, start with a checked template or normalize the bundled defaults. If using bullets, choose Unicode glyphs covered by the assigned font and verify them in preview. Preserve the original styles and numbering when editing an existing document. The following new-document example uses a single verified family and has no lists.

```python
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

from docx import Document
from docx.oxml.ns import qn
from lxml import etree

document = Document()
family = "Noto Sans CJK SC"  # Use the family confirmed by the environment check.
for name in ("Normal", "Title", "Heading 1", "Caption"):
    document.styles[name].paragraph_format.widow_control = True
for name in ("Title", "Heading 1"):
    document.styles[name].paragraph_format.keep_with_next = True

document.add_heading("项目报告", level=0)
document.add_paragraph("摘要", style="Heading 1")
document.add_paragraph("在此填写实际核对的结论。")

draft = BytesIO()
document.save(draft)
template_parts = {"word/styles.xml", "word/stylesWithEffects.xml", "word/numbering.xml"}
with ZipFile(draft) as source, ZipFile("report.docx", "w", ZIP_DEFLATED) as output:
    for name in source.namelist():
        data = source.read(name)
        if name in template_parts:
            root = etree.fromstring(data)
            for fonts in root.iter(qn("w:rFonts")):
                for attr in ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme"):
                    fonts.attrib.pop(qn(f"w:{attr}"), None)
                for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
                    fonts.set(qn(f"w:{attr}"), family)
            data = etree.tostring(root, encoding="UTF-8", xml_declaration=True)
        output.writestr(name, data)
```

python-docx does not paginate or render documents. Do not represent ordinary replacement, colored text, or comments as tracked changes. When real revisions or unsupported OOXML features matter, preserve their package parts and verify the requested operation rather than silently discarding them.

## Check and deliver

Run the shared checker with the selected Python executable; `<skill-directory>` is this loaded skill's resource base:

```text
<python> <skill-directory>/../scripts/check_office.py <document.docx> --out <checks.json>
```

It checks ZIP/XML integrity and internal relationships, and reports paragraphs, logical table dimensions, and sections. Optional `--contains TEXT` arguments assert required text. A successful structural check does not verify pagination, clipping, fonts, or visual appearance. Compare the summary and reopened document with the user's request, including unchanged content that matters to an edit.

If `render_document` is available and visual inspection is useful, call it on the final DOCX without `pages` to prepare page 1 and learn `pageCount`. On a ready result, request the pages relevant to the changes and use `read_image` on those paths. For a formal science report, view only 2–3 pages with important figures or tables, or the existing pages if shorter. Check page breaks, clipped text, headings, table widths, and consistency with the requested format or source design. Fix the source and render the affected pages again. On `status: "skipped"`, complete structural and content checks and state the visual inspection limit.

Use the available rendering tool for this check. Review `warnings` such as missing fonts. LibreOffice pagination can differ from Microsoft Word. If rendering is unavailable or fails, preserve the usable document and report the inspection limit; do not require the user to install a renderer.

For ordinary Office work, call `present({"files":[{"path":"report.docx"}]})` with the actual final DOCX path. For a formal research report, follow the active research delivery contract. A report batch with citations uses `present({"files":[{"path":"report.docx"},{"path":"references.json"}]})` so the same batch reaches L1 with structured citations. When the DOCX itself is the main item in a review task with `replacesFeedbackIds`, keep exactly two files in that batch, the revised DOCX and its same-directory `manifest.json` with top-level `citations`.

Keep final files in place and omit temporary QA reports unless requested. If `present` is unavailable, provide the final workspace path using the session's supported file delivery method.
