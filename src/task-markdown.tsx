import { lazy, memo, Suspense } from "react";

const Markdown = lazy(async () => {
  try {
    const [{ default: Render }, { default: gfm }] = await Promise.all([import("react-markdown"), import("remark-gfm")]);
    return { default: ({ text }: { text: string }) =>
      <Render skipHtml remarkPlugins={[gfm]} disallowedElements={["img", "a", "input"]} unwrapDisallowed>{text}</Render> };
  } catch {
    // A tab can outlive its asset version after an upgrade. Keep the report readable.
    return { default: ({ text }: { text: string }) => <p style={{ whiteSpace: "pre-wrap" }}>{text}</p> };
  }
});

export const responseText = (value: string) => value.replace(
  /^ {0,3}(?:```+|~~~+)\s*agent-autoloop[^\n]*(?:\n|$)[\s\S]*?(?:^ {0,3}(?:```+|~~~+) *$|(?![\s\S]))/gim,
  "",
).trim();

export const TaskMarkdown = memo(function TaskMarkdown({ value }: { value: string }) {
  const text = responseText(value);
  return <div className="task-markdown"><Suspense fallback={<p>{text}</p>}><Markdown text={text} /></Suspense></div>;
});
