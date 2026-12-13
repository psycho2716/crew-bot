#!/usr/bin/env tsx
// Latency/soak test from this PC to Supabase session pooler
import postgres from "postgres";

const SUPABASE_DB_URL = process.env.SUPABASE_DB_URL;
if (!SUPABASE_DB_URL) {
  console.error("SUPABASE_DB_URL not set");
  process.exit(1);
}

const sql = postgres(SUPABASE_DB_URL, { max: 10, idle_timeout: 30 });

async function testLatency(iterations = 100) {
  console.log(`Running ${iterations} latency tests to Supabase pooler...`);
  console.log(`Pooler: ${SUPABASE_DB_URL.replace(/:[^:@]+@/, ':****@')}\n`);

  // Warm up
  await sql`SELECT 1`;

  const latencies: number[] = [];
  let errors = 0;

  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    try {
      await sql`SELECT 1`;
      const latency = performance.now() - start;
      latencies.push(latency);
    } catch (e) {
      errors++;
      console.error(`  Iteration ${i + 1} failed:`, (e as Error).message);
    }
    // Small delay to not overwhelm
    if (i % 20 === 19) await new Promise(r => setTimeout(r, 100));
  }

  latencies.sort((a, b) => a - b);
  const avg = latencies.reduce((a, b) => a + b, 0) / latencies.length;
  const p50 = latencies[Math.floor(latencies.length * 0.5)];
  const p95 = latencies[Math.floor(latencies.length * 0.95)];
  const p99 = latencies[Math.floor(latencies.length * 0.99)];
  const min = latencies[0];
  const max = latencies[latencies.length - 1];

  console.log("Results:");
  console.log(`  Iterations: ${iterations} (${errors} errors)`);
  console.log(`  Min:        ${min.toFixed(2)} ms`);
  console.log(`  Avg:        ${avg.toFixed(2)} ms`);
  console.log(`  P50:        ${p50.toFixed(2)} ms`);
  console.log(`  P95:        ${p95.toFixed(2)} ms`);
  console.log(`  P99:        ${p99.toFixed(2)} ms`);
  console.log(`  Max:        ${max.toFixed(2)} ms`);

  // Soak test: sustained load for 30 seconds
  console.log("\nSoak test: 30s sustained load (10 concurrent)...");
  const soakStart = Date.now();
  let soakQueries = 0;
  let soakErrors = 0;
  const soakLatencies: number[] = [];

  const workers = Array.from({ length: 10 }, async () => {
    while (Date.now() - soakStart < 30000) {
      const start = performance.now();
      try {
        await sql`SELECT 1`;
        soakLatencies.push(performance.now() - start);
        soakQueries++;
      } catch {
        soakErrors++;
      }
      await new Promise(r => setTimeout(r, 10));
    }
  });

  await Promise.all(workers);

  soakLatencies.sort((a, b) => a - b);
  const soakAvg = soakLatencies.reduce((a, b) => a + b, 0) / soakLatencies.length;
  const soakP50 = soakLatencies[Math.floor(soakLatencies.length * 0.5)];
  const soakP95 = soakLatencies[Math.floor(soakLatencies.length * 0.95)];
  const soakP99 = soakLatencies[Math.floor(soakLatencies.length * 0.99)];

  console.log("Soak results:");
  console.log(`  Duration:   30s`);
  console.log(`  Queries:    ${soakQueries} (${soakErrors} errors)`);
  console.log(`  QPS:        ${(soakQueries / 30).toFixed(1)}`);
  console.log(`  Avg:        ${soakAvg.toFixed(2)} ms`);
  console.log(`  P50:        ${soakP50.toFixed(2)} ms`);
  console.log(`  P95:        ${soakP95.toFixed(2)} ms`);
  console.log(`  P99:        ${soakP99.toFixed(2)} ms`);

  await sql.end();
}

testLatency(100).catch(e => {
  console.error(e);
  process.exit(1);
});