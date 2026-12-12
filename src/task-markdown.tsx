import { lazy, memo, Suspense } from "react";

const Markdown = lazy(async () => {
  const [{ default: Render }, { default: gfm }] = await Promise.all([import("react-markdown"), import("remark-gfm")]);
  return { default: ({ text }: { text: string }) =>
    <Render skipHtml remarkPlugins={[gfm]} disallowedElements={["img", "a", "input"]} unwrapDisallowed>{text}</Render> };
});

export const responseText = (value: string) => value.replace(
  /^ {0,3}(?:```+|~~~+)\s*agent-autoloop[^\n]*(?:\n|$)[\s\S]*?(?:^ {0,3}(?:```+|~~~+) *$|(?![\s\S]))/gim,
  "",
).trim();

export const TaskMarkdown = memo(function TaskMarkdown({ value }: { value: string }) {
  const text = responseText(value);
  return <div className="task-markdown"><Suspense fallback={<p>{text}</p>}><Markdown text={text} /></Suspense></div>;
});
