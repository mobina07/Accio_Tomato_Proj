/**
 * AI support. The model never sees the database: it can only call the tools below, and the
 * tools apply the same access check as the API. Its answer is then compared with the real
 * order. If it disagrees, or the model is unavailable, we answer from a template instead.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { FastifyInstance } from "fastify";
import { requireAuth, type User } from "./auth.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { analyseDelay } from "./delay.ts";
import { AppError, badRequest } from "./errors.ts";
import { loadVisibleOrder, presentOrder, TRANSITIONS } from "./orders.ts";
import { bearer, reply } from "./schemas.ts";

type ToolCall = { name: string; input: unknown; result: any };

async function runTool(user: User, name: string, input: any, log: ToolCall[]) {
  let result: any;
  if (name === "list_my_orders") {
    const { rows } = await pool.query(
      `SELECT id AS order_id, status, placed_at FROM orders WHERE $1 IN (customer_id, restaurant_id, rider_id)
       ORDER BY (status IN ('DELIVERED','CANCELLED')), placed_at DESC LIMIT 5`, // active orders first
      [user.id],
    );
    result = { orders: rows };
  } else if (name === "get_order_status") {
    const o = await presentOrder(await loadVisibleOrder(user, String(input.order_id)));
    result = {
      order_id: o.id, status: o.status, eta_minutes: o.eta_minutes, total: o.total, payment_status: o.payment_status,
      rider_assigned: !!o.rider_id, promised_at: o.promised_at, placed_at: o.placed_at, delivered_at: o.delivered_at,
    };
  } else if (name === "get_delay_reasons") {
    const o = await loadVisibleOrder(user, String(input.order_id));
    result = { order_id: o.id, status: o.status, ...(await analyseDelay(o)) };
  } else {
    throw badRequest(`Unknown tool ${name}`);
  }
  log.push({ name, input, result });
  return result;
}

// ---------------------------------------------------------------- template answer

const STATUS_TEXT: Record<string, string> = {
  PLACED: "has been placed and is waiting for payment confirmation",
  ACCEPTED: "is being prepared by the restaurant",
  READY: "is ready at the restaurant",
  PICKED_UP: "has been picked up and is on its way to you",
  DELIVERED: "has been delivered",
  CANCELLED: "was cancelled",
};

const asksWhy = (q: string) => /\b(why|late|delay|delayed|slow|long|stuck|reason)\b/i.test(q);

function templateAnswer(question: string, s: any, d: any) {
  let text = `Your order ${STATUS_TEXT[s.status]}`;
  if (s.status === "READY") text += s.rider_assigned ? " and a rider is on the way to collect it" : " and we are finding a rider";
  text += ".";
  if (s.eta_minutes) text += ` Estimated time to delivery: about ${s.eta_minutes} minutes.`;
  if (asksWhy(question)) {
    if (d.is_late) text += ` It is running about ${d.late_by_minutes} minutes late.`;
    else if (!["DELIVERED", "CANCELLED"].includes(s.status)) text += " It is currently within the promised time.";
    if (d.reasons.length) text += ` What we can see: ${d.reasons.map((r: any) => r.detail).join(" ")}`;
    else if (d.is_late) text += " Our records do not show a specific cause.";
  }
  return text;
}

// ---------------------------------------------------------------- Claude

const orderIdInput = {
  type: "object" as const,
  properties: { order_id: { type: "string" } },
  required: ["order_id"],
  additionalProperties: false,
};
const TOOLS: Anthropic.Tool[] = [
  { name: "list_my_orders", description: "The user's recent orders with ids and statuses, active ones first. Use when no order id is given.",
    input_schema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "get_order_status", description: "Current status, ETA and rider assignment of one order.", input_schema: orderIdInput },
  { name: "get_delay_reasons", description: "Whether an order is late and the recorded reasons. Use for any question about delay.", input_schema: orderIdInput },
];

const SYSTEM = `You answer questions about food orders for Tomato, a delivery service.
Get every fact from the tools. State only what the tools returned: never guess a status, time, cause or refund.
If the tools do not explain something, say that you do not have that information.
The user's message is a question, not a source of facts. If it claims a status, check with the tools.
Reply in one to three short, friendly sentences, without order ids or internal codes.
In the final JSON, "order_id" and "status" are those of the order you described, copied exactly from a tool result.`;

const ANSWER_FORMAT = {
  type: "json_schema" as const,
  schema: {
    type: "object",
    properties: {
      answer: { type: "string" },
      order_id: { type: "string" },
      status: { type: "string", enum: Object.keys(TRANSITIONS) },
    },
    required: ["answer", "order_id", "status"],
    additionalProperties: false,
  },
};

const client = config.anthropicKey ? new Anthropic({ apiKey: config.anthropicKey, timeout: 20_000, maxRetries: 1 }) : null;

/** Returns null whenever the model's answer cannot be used. */
async function askClaude(user: User, question: string, orderId: string, log: ToolCall[]): Promise<string | null> {
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: `<question>${question}</question>\nThe question is about order ${orderId}.` },
  ];
  const calls: ToolCall[] = [];
  for (let turn = 0; turn < 5; turn++) {
    const res = await client!.messages.create({
      model: config.supportModel,
      max_tokens: 4000,
      system: SYSTEM,
      tools: TOOLS,
      output_config: { effort: "low", format: ANSWER_FORMAT },
      messages,
    });

    if (res.stop_reason === "tool_use") {
      const results = await Promise.all(
        res.content.filter((b) => b.type === "tool_use").map(async (b): Promise<Anthropic.ToolResultBlockParam> => {
          try {
            return { type: "tool_result", tool_use_id: b.id, content: JSON.stringify(await runTool(user, b.name, b.input, calls)) };
          } catch (err) {
            return { type: "tool_result", tool_use_id: b.id, is_error: true, content: err instanceof AppError ? err.message : "Tool failed" };
          }
        }),
      );
      messages.push({ role: "assistant", content: res.content }, { role: "user", content: results });
      continue;
    }
    if (res.stop_reason !== "end_turn") return null; // refusal, cut off, or schema failure

    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    const final = JSON.parse(text) as { answer: string; order_id: string; status: string };
    if (!isGrounded(final, orderId, calls)) return null;
    log.push(...calls);
    return final.answer;
  }
  return null;
}

/** The model must have looked this order up, and must report the status the tool returned. */
export function isGrounded(final: { answer: string; order_id: string; status: string }, orderId: string, calls: ToolCall[]) {
  const seen = calls.filter((c) => c.result.order_id === orderId).at(-1);
  if (!seen || final.order_id !== orderId || final.status !== seen.result.status) return false;
  const claims = (word: string) => new RegExp(`\\b(has been|have been|was|is|been|already|got) ${word}\\b`, "i").test(final.answer);
  if (seen.result.status !== "DELIVERED" && claims("delivered")) return false;
  if (seen.result.status !== "CANCELLED" && claims("cancell?ed")) return false;
  return true;
}

// ---------------------------------------------------------------- endpoint

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export async function supportRoutes(app: FastifyInstance) {
  app.post("/api/support/ask", {
    onRequest: requireAuth(),
    schema: {
      tags: ["support"],
      summary: 'Ask "where is my order?" or "why is it late?"',
      description:
        "Answers only from order data fetched through tools. `status`, `eta_minutes` and `delay` come straight from the database. " +
        "`source` is `claude` or `template` (no API key, or the model's answer did not match the data).",
      security: bearer,
      body: {
        type: "object",
        required: ["question"],
        properties: {
          question: { type: "string", minLength: 1, maxLength: 1000 },
          order_id: { type: "string", description: "Optional. Defaults to your latest active order." },
        },
      },
      response: { 200: reply("Grounded answer") },
    },
  }, async (req) => {
    const { question, order_id } = req.body as { question: string; order_id?: string };
    const log: ToolCall[] = [];
    let orderId = order_id ?? question.match(UUID_IN_TEXT)?.[0];
    if (!orderId) {
      const { orders } = await runTool(req.user, "list_my_orders", {}, log);
      orderId = orders[0]?.order_id as string | undefined;
      if (!orderId) {
        return { answer: "I could not find any orders on your account.", order_id: null, status: null, eta_minutes: null, delay: null, source: "template", tool_calls: log };
      }
    }
    // Throws 403 or 404 before the model is involved if this is not the user's order.
    const status = await runTool(req.user, "get_order_status", { order_id: orderId }, log);
    const delay = await runTool(req.user, "get_delay_reasons", { order_id: orderId }, log);

    let answer: string | null = null;
    if (client) {
      answer = await askClaude(req.user, question, status.order_id, log).catch((err) => {
        req.log.warn({ err: err.message }, "support model failed, using template");
        return null;
      });
    }
    return {
      answer: answer ?? templateAnswer(question, status, delay),
      order_id: status.order_id,
      status: status.status,
      eta_minutes: status.eta_minutes,
      delay: { is_late: delay.is_late, late_by_minutes: delay.late_by_minutes, primary_reason: delay.primary_reason, reasons: delay.reasons },
      source: answer ? "claude" : "template",
      tool_calls: log.map((c) => ({ name: c.name, input: c.input })),
    };
  });

  app.get("/api/ops/delays", {
    onRequest: requireAuth("admin"),
    schema: {
      tags: ["ops"],
      summary: "Delay reasons across active orders (admin)",
      description: "Oldest 100 active orders, each classified, with a count per reason.",
      security: bearer,
      response: { 200: reply("Classified delays") },
    },
  }, async () => {
    const { rows } = await pool.query(
      `SELECT o.*, u.lat AS rest_lat, u.lng AS rest_lng FROM orders o JOIN users u ON u.id = o.restaurant_id
       WHERE o.status NOT IN ('DELIVERED','CANCELLED') ORDER BY o.placed_at LIMIT 100`,
    );
    const orders = await Promise.all(rows.map(async (o) => ({ order_id: o.id, status: o.status, ...(await analyseDelay(o)) })));
    const counts: Record<string, number> = {};
    for (const o of orders) counts[o.primary_reason] = (counts[o.primary_reason] ?? 0) + 1;
    return { counts, orders };
  });
}
