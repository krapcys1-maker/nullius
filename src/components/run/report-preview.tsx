"use client";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";

/**
 * The final report, as the user reads it.
 *
 * An empty or whitespace-only `markdown` used to render as an empty bordered
 * card sitting under the heading "Final report" — a report that exists as a
 * row but says nothing, presented with exactly the same framing as a complete
 * one. rehypeSanitize can also strip a body down to nothing (a report whose
 * content was, say, entirely inside HTML), which produced the same blank card
 * from a non-empty input. Both are stated instead of shown as blank space.
 */
export function ReportPreview({ markdown }: { markdown: string }) {
  const isBlank = !markdown || markdown.trim().length === 0;
  if (isBlank) {
    return (
      <div className="border border-dashed border-amber-400/40 rounded-md p-4 bg-card text-xs text-amber-400/80">
        A final report row exists for this run but its markdown is empty. This is not a report with nothing to say — it is a report
        that was never written. Check the MetaReview task in the inspector.
      </div>
    );
  }
  return (
    <div className="border border-border rounded-md p-4 bg-card prose-os max-w-none">
      <ReactMarkdown rehypePlugins={[rehypeSanitize]} remarkPlugins={[remarkGfm]}>
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
