const { randomUUID } = require("node:crypto");
const { appendFileSync, readFileSync } = require("node:fs");
const argv = process.argv.slice(2);
const mode = process.env.AGY_FIXTURE_MODE;
if (Object.keys(process.env).some((key) => /^(?:AUTOLOOP_ROUTER_|AGENT_AUTOLOOP_SECRET_)/i.test(key))) process.exit(3);
if (argv.includes("--version")) { console.log("1.5.20"); process.exit(0); }
if (argv.includes("--help")) {
  console.error("--print --output-format stream-json --conversation --model --effort --sandbox --disable-slash-commands");
  process.exit(0);
}
if (argv[0] === "models") {
  if (mode === "auth") { console.error("Please sign in to view available models."); process.exit(1); }
  console.log("fixture-plain-model  Fixture\ngemini-3.6-flash-low\tGemini Flash (Low)");
  process.exit(0);
}
if (argv.includes("--print=/effort")) {
  console.log(JSON.stringify({ status: "SUCCESS", response: "Current: medium\nAvailable effort levels: low, medium, high" }));
  process.exit(0);
}
const value = (key) => argv.includes(key) ? argv[argv.indexOf(key) + 1] : undefined;
const log = process.env.AGY_FIXTURE_LOG;
if (argv[0] === "conversations" && argv[1] === "list") {
  if (log && mode !== "missing-before-launch") {
    for (const row of readFileSync(log, "utf8").trim().split("\n")) console.log(JSON.parse(row).conversation);
  }
  process.exit(0);
}
const conversation = value("--conversation") || randomUUID();
if (log) appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd(), conversation }) + "\n");
const json = (event) => console.log(JSON.stringify(event));
if (mode === "missing" || (mode === "bad-receipt" && value("--conversation"))) {
  console.error("conversation not found");
  process.exit(1);
}
json({event:"init", conversation_id:conversation, init:{cwd:process.cwd(),permission_mode:"request-review",model:value("--model")}});
json({event:"step_update", step_update:{conversation_id:conversation,step_type:"agent_response",state:"DONE",text_delta:"忽略中间片段"}});
if (mode === "wait") { setTimeout(() => process.exit(2), 20_000); return; }
if (mode === "large-output") {
  for (let index = 0; index < 4000; index++) {
    json({event:"step_update",step_update:{conversation_id:conversation,step_type:"agent_response",state:"ACTIVE",
      text_delta:"详细输出".repeat(24)}});
  }
}
if (mode === "deny") console.error("Tool run_command requires approval and was skipped");
json({event:"result",result:{conversation_id:conversation,status:"SUCCESS",
  response:mode === "bad-receipt" ? "没跑成：回执验收\n\n```agent-autoloop\n{\n```" : "已完成模拟任务\n\n## 检查报告\n\n中文正文",
  num_turns:value("--conversation") ? 2 : 1,usage:{input_tokens:12,output_tokens:4,cache_read_tokens:3}}});
if (mode === "nonzero") process.exitCode = 1;
