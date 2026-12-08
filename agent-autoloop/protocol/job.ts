import type { Rule } from "../kernel/rules.ts";

export const CONTROL_SOURCE = "owner:control";
export const CONTINUATION_EVENT = "owner.continued";
export const RESTART_EVENT = "owner.restarted";
export const STOP_EVENT = "owner.stopped";
export type Job = {
  run: number;
  token: string;
  attempt: number;
  rule: Pick<Rule, "name" | "cwd" | "skill" | "prompt" | "title" | "emits">;
  agent: {
    id: string;
    name: string;
    use: string;
    model?: string;
    effort?: string;
    providerRef?: string;
    tier?: string;
    access: string;
    command?: string[];
    program?: string;
    timeout?: number;
  };
  session: string | null;
  subscriptionRequests?: true;
  continuation?: "resume" | "fresh";
  askFirst: string[];
  context: {
    events: {
      id: string;
      source: string;
      sourceName: string;
      type: string;
      subject: string;
      summary: string;
      detail: string;
      link: string;
      receivedAt: string;
      hops?: number;
    }[];
    answers: {
      card: number;
      title: string;
      options: string[];
      choice: number | null;
      chosen: string | null;
      text: string | null;
      about: string;
      by: string | null;
      at: string;
      events: string[];
    }[];
    timers: { key: string; about: string; at: string; events: string[] }[];
    waiting: { key: string; about: string; at: string; events: string[] }[];
    open: { card: number; title: string; text: string; at: string }[];
    decided: { card: number; title: string; choice: string | null; at: string }[];
  };
};
