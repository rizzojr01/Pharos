import assert from "node:assert/strict";
import { test } from "node:test";

import { handleNlRoute } from "../server.mjs";
import { INTENT_SCHEMA } from "../prompt.mjs";

const RESERVOIR_INTENT = {
  start_query: "Engineers' Gate, New York",
  end_query: null,
  via_queries: ["Jacqueline Kennedy Onassis Reservoir, New York"],
  amenity_stops: [],
  roundtrip: true,
  profile_hint: "none",
  spoken_gloss: "from the 90th Street entrance, around the reservoir, and back",
};

function stubLlm({ stopReason = "end_turn", text = JSON.stringify(RESERVOIR_INTENT) } = {}) {
  const calls = [];
  return {
    calls,
    messages: {
      create: async (params) => {
        calls.push(params);
        return {
          model: params.model,
          stop_reason: stopReason,
          content: [{ type: "text", text }],
        };
      },
    },
  };
}

test("happy path returns parsed intent", async () => {
  const llm = stubLlm();
  const { status, json } = await handleNlRoute(
    {
      utterance:
        "walk me from the 90th Street entrance around the reservoir loop and back",
      near: [-73.955, 40.785],
    },
    llm,
  );
  assert.equal(status, 200);
  assert.deepEqual(json.intent, RESERVOIR_INTENT);
  assert.equal(json.model, "claude-opus-4-8");
  // Structured outputs + pinned prompt actually sent.
  const params = llm.calls[0];
  assert.equal(params.output_config.format.schema, INTENT_SCHEMA);
  assert.match(params.system[0].text, /never invent places/);
  const userMsg = JSON.parse(params.messages[0].content);
  assert.deepEqual(userMsg.user_location, [-73.955, 40.785]);
});

test("empty utterance is a 400 without calling the LLM", async () => {
  const llm = stubLlm();
  const { status } = await handleNlRoute({ utterance: "   " }, llm);
  assert.equal(status, 400);
  assert.equal(llm.calls.length, 0);
});

test("oversized utterance is truncated to 500 chars", async () => {
  const llm = stubLlm();
  await handleNlRoute({ utterance: "x".repeat(2000) }, llm);
  const sent = JSON.parse(llm.calls[0].messages[0].content).utterance;
  assert.equal(sent.length, 500);
});

test("malformed near is passed as null", async () => {
  const llm = stubLlm();
  await handleNlRoute({ utterance: "walk", near: ["a", "b"] }, llm);
  assert.equal(JSON.parse(llm.calls[0].messages[0].content).user_location, null);
});

test("refusal stop reason is a 502, not parsed", async () => {
  const llm = stubLlm({ stopReason: "refusal", text: "" });
  const { status, json } = await handleNlRoute({ utterance: "walk" }, llm);
  assert.equal(status, 502);
  assert.equal(json.error, "llm_failed");
});

test("LLM transport error is a 502", async () => {
  const llm = {
    messages: {
      create: async () => {
        throw new Error("overloaded");
      },
    },
  };
  const { status, json } = await handleNlRoute({ utterance: "walk" }, llm);
  assert.equal(status, 502);
  assert.match(json.message, /overloaded/);
});

test("park + nearby context is forwarded, sanitized and capped", async () => {
  const llm = stubLlm();
  await handleNlRoute(
    {
      utterance: "walk",
      current_park: "  Central Park  ",
      nearby_places: ["Great Lawn", 42, "", "x".repeat(200), ...Array(60).fill("Pond")],
    },
    llm,
  );
  const sent = JSON.parse(llm.calls[0].messages[0].content);
  assert.equal(sent.current_park, "Central Park");
  assert.equal(sent.nearby_places[0], "Great Lawn");
  assert.equal(sent.nearby_places[1].length, 80);
  assert.equal(sent.nearby_places.length, 40);
});

test("missing context is sent as null park and empty places", async () => {
  const llm = stubLlm();
  await handleNlRoute({ utterance: "walk", nearby_places: "Pond" }, llm);
  const sent = JSON.parse(llm.calls[0].messages[0].content);
  assert.equal(sent.current_park, null);
  assert.deepEqual(sent.nearby_places, []);
});

test("schema requires the open-ended walk and clarify fields", () => {
  for (const k of ["walk_minutes", "walk_distance_ft", "clarify"]) {
    assert.ok(INTENT_SCHEMA.required.includes(k), k);
    assert.ok(INTENT_SCHEMA.properties[k], k);
  }
  assert.deepEqual(INTENT_SCHEMA.properties.clarify.required, ["question", "options"]);
});

test("prompt states the proximity assumption and bare generic words", async () => {
  const { SYSTEM_PROMPT } = await import("../prompt.mjs");
  assert.match(SYSTEM_PROMPT, /close to user_location/);
  assert.match(SYSTEM_PROMPT, /means the NEAREST one/);
  assert.match(SYSTEM_PROMPT, /"start_query": "library"/);
});
