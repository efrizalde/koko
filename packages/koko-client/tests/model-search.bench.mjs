import { indexModelChoices, modelChoices } from "../src/models.ts";
import assert from "node:assert/strict";

for (const size of [100, 2000]) {
  const models = Array.from({length: size}, (_, i) => ({
    id: "vendor/model-" + i, display_name: (i % 10 ? "Model " : "Modèl ") + i, provider: "openrouter",
  }));
  const times = [];
  const cpu = process.cpuUsage();
  for (let i = 0; i < 120; i++) {
    const start = performance.now();
    const result = modelChoices(models, null, ["m", "mo", "mod", "mode", "model", "model open"][i % 6]);
    times.push(performance.now() - start);
    assert.equal(result.models.length, size);
  }
  const used = process.cpuUsage(cpu);
  const cold = times.shift();
  times.sort((a,b) => a-b);
  console.log({size, cold, median: times[59], p95: times[113], cpuMs: (used.user+used.system)/1000, rss: process.memoryUsage().rss});
}

const rows = Array.from({ length: 2000 }, (_, i) => ({ id: "vendor/model-" + i, display_name: "Model " + i }));
const choices = modelChoices(rows).models;
const times = [];
for (let i = 0; i < 30; i++) {
  const start = performance.now();
  const index = indexModelChoices(rows);
  for (const choice of choices) {
    if (choice.id && !index.get(choice.id)) throw new Error("Missing choice");
  }
  times.push(performance.now() - start);
}
times.sort((a, b) => a - b);
console.log({ indexedChoices: rows.length, median: times[15], p95: times[28] });
