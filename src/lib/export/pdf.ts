/**
 * PDF export using `pdfkit` + `markdown-it`.
 *
 * We render the report markdown to a token stream, then walk those tokens to
 * draw a clean black & white PDF: serif body, hairline header, page numbers,
 * generated timestamp, references with hanging indent.
 */
import PDFDocument from "pdfkit";
import MarkdownIt from "markdown-it";
import { collectExportProvenance, renderExportProvenance } from "./markdown";

const md = new MarkdownIt({ html: false, breaks: false, linkify: true, typographer: true });

interface RenderTextOptions {
  font?: "regular" | "bold" | "italic" | "boldItalic" | "mono";
  size?: number;
  indent?: number;
  paragraphAfter?: number;
}

export interface PdfBundle {
  filename: string;
  buffer: Buffer;
}

export async function buildRunPdf(runId: string): Promise<PdfBundle> {
  // Same export-time provenance banner as the markdown export, from the same
  // source, so the two exports of one run can never disagree about the run's
  // state or drift apart as one is updated and the other is not.
  const { report, provenance } = await collectExportProvenance(runId);
  const buf = await renderReportPdf(report.title, `${renderExportProvenance(provenance)}\n${report.markdown}`);
  return { filename: `researchos-run-${runId.slice(0, 10)}.pdf`, buffer: buf };
}

export function renderReportPdf(title: string, markdown: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "LETTER",
      margins: { top: 60, bottom: 60, left: 60, right: 60 },
      bufferPages: true,
      autoFirstPage: false,
      info: {
        Title: title,
        Author: "ResearchOS",
        Subject: "ResearchOS final report",
        Producer: "ResearchOS PDF exporter",
      },
    });

    const chunks: Buffer[] = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.addPage();

    // Header
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#000");
    doc.text("ResearchOS", { continued: true });
    doc.font("Helvetica").fillColor("#555");
    doc.text(`   ·   final report   ·   generated ${new Date().toISOString()}`, { align: "left" });
    doc.moveDown(0.2);
    doc.strokeColor("#000").lineWidth(0.6).moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).stroke();
    doc.moveDown(0.6);

    // Tokens
    const tokens = md.parse(markdown, {});
    for (const block of buildBlocks(tokens)) {
      if (block.kind === "rule") {
        doc
          .strokeColor("#999")
          .lineWidth(0.4)
          .moveTo(doc.page.margins.left, doc.y + 2)
          .lineTo(doc.page.width - doc.page.margins.right, doc.y + 2)
          .stroke();
        doc.moveDown(0.4);
        continue;
      }
      renderParagraph(doc, block.text, block.opts);
    }

    // Page numbers
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.font("Helvetica").fontSize(8).fillColor("#777");
      doc.text(`${i + 1} / ${range.count}`, doc.page.margins.left, doc.page.height - 40, {
        align: "right",
        width: doc.page.width - doc.page.margins.left - doc.page.margins.right,
      });
    }

    doc.end();
  });
}

export type RenderBlock =
  | { kind: "text"; text: string; opts: RenderTextOptions }
  | { kind: "rule" };

type Tokens = ReturnType<MarkdownIt["parse"]>;

function textBlock(text: string, opts: RenderTextOptions): RenderBlock {
  return { kind: "text", text, opts };
}

/** Index of the token closing the container that opens at `openIdx`. Returns tokens.length when unterminated. */
function matchingCloseIndex(tokens: Tokens, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    depth += tokens[i].nesting;
    if (depth === 0 && i > openIdx) return i;
    if (depth === 0 && i === openIdx && tokens[i].nesting === 0) return i;
  }
  return tokens.length;
}

/**
 * Flattens a markdown token stream into the blocks the PDF draws.
 *
 * Exported and pure so what the PDF *says* can be asserted without parsing
 * a PDF. The previous walker was tested only by
 * `expect(buf.length).toBeGreaterThan(500)`, which passes just as happily
 * when every heading and paragraph has been dropped.
 *
 * Content loss is the failure mode this function is written against: a
 * report reader has no way to tell a section that was omitted from a
 * section that was never written. Anything this walker cannot render is
 * emitted as a visible marker, never skipped.
 */
export function buildBlocks(tokens: Tokens, depth = 0, listPrefix?: (index: number) => string): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  const indent = depth * 12;
  let itemIndex = 0;
  let i = 0;

  while (i < tokens.length) {
    const t = tokens[i];
    switch (t.type) {
      case "heading_open": {
        const level = Number(t.tag.slice(1)) || 2;
        const close = matchingCloseIndex(tokens, i);
        const text = collectInline(tokens, i + 1, close);
        if (text) blocks.push(textBlock(text, { font: "bold", size: level === 1 ? 18 : level === 2 ? 14 : 12, indent, paragraphAfter: 4 }));
        i = close + 1;
        break;
      }
      case "paragraph_open": {
        const close = matchingCloseIndex(tokens, i);
        const text = collectInline(tokens, i + 1, close);
        const prefix = listPrefix && itemIndex === 0 ? listPrefix(0) : "";
        if (text) blocks.push(textBlock(prefix + text, { font: "regular", size: 10.5, indent, paragraphAfter: 6 }));
        if (prefix) itemIndex++;
        i = close + 1;
        break;
      }
      case "bullet_list_open":
      case "ordered_list_open": {
        const isOrdered = t.type === "ordered_list_open";
        const close = matchingCloseIndex(tokens, i);
        // Walk direct children (list_item_open ... list_item_close) so a
        // NESTED list recurses instead of terminating its parent. The old
        // walker scanned for the first `list_item_close`/`*_list_close` it
        // saw, so a nested list ended the outer item AND the outer list, and
        // every sibling item after it fell through to the top-level switch
        // and rendered as an unbulleted paragraph.
        let n = 0;
        let j = i + 1;
        while (j < close) {
          if (tokens[j].type === "list_item_open") {
            const itemClose = matchingCloseIndex(tokens, j);
            const marker = isOrdered ? `${n + 1}.  ` : "•  ";
            const inner = buildBlocks(tokens.slice(j + 1, itemClose), depth + 1, () => marker);
            if (inner.length === 0) blocks.push(textBlock(marker.trim(), { font: "regular", size: 10.5, indent: indent + 12, paragraphAfter: 3 }));
            else blocks.push(...inner);
            n++;
            j = itemClose + 1;
          } else {
            j++;
          }
        }
        i = close + 1;
        break;
      }
      case "table_open": {
        // Rendered as flowing paragraphs to keep the pdfkit dependency small.
        const close = matchingCloseIndex(tokens, i);
        const rows: string[][] = [];
        let currentRow: string[] = [];
        let j = i + 1;
        while (j < close) {
          const tk = tokens[j];
          if (tk.type === "tr_open") currentRow = [];
          else if (tk.type === "tr_close") rows.push(currentRow);
          else if (tk.type === "th_open" || tk.type === "td_open") {
            const cellClose = matchingCloseIndex(tokens, j);
            currentRow.push(collectInline(tokens, j + 1, cellClose));
            j = cellClose;
          }
          j++;
        }
        for (const [ri, row] of rows.entries()) {
          blocks.push(textBlock(row.join("  |  "), { font: ri === 0 ? "bold" : "regular", size: 9.5, indent, paragraphAfter: 2 }));
        }
        i = close + 1;
        break;
      }
      case "blockquote_open": {
        const close = matchingCloseIndex(tokens, i);
        const inner = buildBlocks(tokens.slice(i + 1, close), depth + 1);
        for (const b of inner) {
          if (b.kind === "text") blocks.push(textBlock(b.text, { ...b.opts, font: "italic", size: 10 }));
          else blocks.push(b);
        }
        i = close + 1;
        break;
      }
      case "hr":
        blocks.push({ kind: "rule" });
        i++;
        break;
      case "fence":
      case "code_block": {
        // Reachable at any depth now. Previously only the top-level switch
        // handled these, so a fenced block inside a list item or blockquote
        // — where this report puts its JSON verdicts — vanished from the PDF.
        const text = t.content || "";
        if (text.trim()) blocks.push(textBlock(text, { font: "mono", size: 9.5, indent: indent + 8, paragraphAfter: 4 }));
        i++;
        break;
      }
      case "inline": {
        // An orphaned inline (a container this walker did not open). Render
        // it rather than dropping it.
        const text = inlineText(t);
        if (text) blocks.push(textBlock(text, { font: "regular", size: 10.5, indent, paragraphAfter: 6 }));
        i++;
        break;
      }
      default: {
        if (t.nesting === 1) {
          // An opening token for a container this walker does not know how
          // to lay out. Skip its span, but say so on the page — silently
          // omitting a section is exactly the failure a report reader cannot
          // detect.
          const close = matchingCloseIndex(tokens, i);
          const text = collectInline(tokens, i + 1, close);
          blocks.push(textBlock(text ? `[unrendered ${t.type.replace(/_open$/, "")} block] ${text}` : `[unrendered ${t.type.replace(/_open$/, "")} block]`, { font: "italic", size: 9, indent, paragraphAfter: 3 }));
          i = close + 1;
        } else if (t.nesting === 0 && t.type !== "text" && t.content && t.content.trim() && t.type !== "softbreak" && t.type !== "hardbreak") {
          blocks.push(textBlock(t.content, { font: "regular", size: 10.5, indent, paragraphAfter: 6 }));
          i++;
        } else {
          i++;
        }
        break;
      }
    }
  }

  return blocks;
}

/** Flattens one inline token's children to plain text. Images and unknown inline nodes keep their text rather than disappearing. */
function inlineText(inline: Tokens[number]): string {
  const children = inline.children ?? [];
  const parts: string[] = [];
  for (const c of children) {
    if (c.type === "text") parts.push(c.content);
    else if (c.type === "softbreak" || c.type === "hardbreak") parts.push(" ");
    else if (c.type === "code_inline") parts.push(c.content);
    else if (c.type === "link_open") {
      // The old code pushed a literal "[" here that no later replace ever
      // removed, so every link rendered as "[ (url) text" — the References
      // section of every exported report.
      const href = c.attrGet("href") ?? "";
      if (href) parts.push(`__LINK__|${href}|`);
    } else if (c.type === "image") {
      // Images cannot be drawn by this exporter, but an image with alt text
      // carries meaning; dropping it silently loses it.
      const alt = c.content || c.attrGet("alt") || "image";
      const src = c.attrGet("src") ?? "";
      parts.push(` [image: ${alt}${src ? ` — ${src}` : ""}] `);
    } else if (c.type === "html_inline") {
      parts.push(c.content);
    }
    // emphasis/strong open+close carry no text of their own; their content
    // arrives as sibling `text` children and is already captured above.
  }
  return parts
    .join("")
    .replace(/__LINK__\|([^|]+)\|/g, " ($1) ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Collects the inline text between `startIdx` and `endIdx` (exclusive).
 *
 * Bounded, deliberately. The previous version scanned forward from
 * `startIdx` with no upper bound looking for the next `inline` token, so a
 * container with no inline child would borrow the text of some unrelated
 * later token and set the walk index past everything in between.
 */
function collectInline(tokens: Tokens, startIdx: number, endIdx: number): string {
  const parts: string[] = [];
  for (let i = startIdx; i < Math.min(endIdx, tokens.length); i++) {
    if (tokens[i].type === "inline") parts.push(inlineText(tokens[i]));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function renderParagraph(doc: PDFKit.PDFDocument, text: string, opts: RenderTextOptions) {
  if (!text) return;
  switch (opts.font) {
    case "bold":
      doc.font("Helvetica-Bold");
      break;
    case "italic":
      doc.font("Helvetica-Oblique");
      break;
    case "boldItalic":
      doc.font("Helvetica-BoldOblique");
      break;
    case "mono":
      doc.font("Courier");
      break;
    default:
      doc.font("Helvetica");
  }
  doc.fontSize(opts.size ?? 10.5);
  doc.fillColor("#000");
  const left = doc.page.margins.left + (opts.indent ?? 0);
  const width = doc.page.width - left - doc.page.margins.right;
  doc.text(text, left, doc.y, { width, lineGap: 2 });
  if (opts.paragraphAfter) doc.moveDown((opts.paragraphAfter ?? 6) / 14);
}
