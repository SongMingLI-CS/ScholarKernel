import { Client } from "pg"
import { localEmbedding, projectDistance } from "@/lib/retrieval/hybrid-search"

// Standalone EXPLAIN experiment on temporary tables, never production records.
async function main() {
  const url = new URL(process.env.DATABASE_URL ?? "")
  if (process.env.SCHOLAR_TEST_JOB_DB !== "1" || !["localhost", "127.0.0.1"].includes(url.hostname) ||
      !/test/i.test(url.pathname)) throw new Error("Require a disposable loopback test DB with pgvector")
  const tableRows = Number(process.env.SK_RETRIEVAL_PLAN_ROWS ?? 8192)
  if (![8192, 32768, 65536].includes(tableRows)) throw new Error("Choose 8192, 32768 or 65536 synthetic passages")
  const client = new Client({ connectionString: url.toString() })
  await client.connect()
  try {
    await client.query("BEGIN")
    await client.query("SET LOCAL jit = off")
    await client.query(`
      CREATE TEMP TABLE plan_doc AS SELECT 'doc-' || i AS id, 'v1' AS version, i % 4 AS tenant
        FROM generate_series(1, 128) AS i;
      CREATE TEMP TABLE plan_chunk(id text PRIMARY KEY, doc text, embedding vector(1536));
      CREATE INDEX ON plan_chunk(doc);
    `)
    // Repeated texts create exact-distance ties across tenants and chunk IDs.
    for (let i = 0; i < tableRows; i += 128) {
      const vectors = Array.from({ length: 128 }, (_, j) =>
        localEmbedding("retrieval 机器学习 " + ((i + j) % 991)))
      await client.query(`
        INSERT INTO plan_chunk SELECT 'chunk-' || ($1::integer + n), 'doc-' || n, v::text::vector
        FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY t(v,n)
      `, [i, JSON.stringify(vectors)])
    }
    await client.query("CREATE INDEX ON plan_chunk USING hnsw (embedding vector_cosine_ops)")
    await client.query("ANALYZE plan_doc; ANALYZE plan_chunk")
    const scope = `FROM plan_chunk c JOIN plan_doc d ON d.id = c.doc
      WHERE tenant = $2 AND version = 'v1' AND embedding IS NOT NULL`
    const limited = (expression: string) =>
      `SELECT id, row_number() OVER (ORDER BY distance, id)::integer AS rank FROM (
          SELECT c.id, ${expression} AS distance ${scope}
          ORDER BY distance, c.id LIMIT $3
        ) nearest ORDER BY rank`
    const plans = [
      `SELECT c.id, row_number() OVER (ORDER BY (embedding <=> $1::vector) + 0, c.id)::integer AS rank
         ${scope} ORDER BY rank LIMIT $3`,
      // Diagnostic control only: an approximate scan can choose different rows.
      limited("embedding <=> $1::vector"),
      // Reuse the production parameterized order expression, supplying $1 per case.
      limited(projectDistance([]).text),
    ]
    const names = ["exact-reference", "unguarded-control", "scoped-exact-limit"]
    const ms: number[][] = plans.map(() => [])
    const shapes = plans.map(() => new Set<string>())
    const mismatches = [0, 0, 0]
    const returned = [0, 0, 0]
    let cases = 0
    let verifiedRanks = 0
    for (const tenant of [0, 2]) for (const k of [40, 64, 240]) for (const query of ["retrieval 71", "机器学习 91"]) {
      const params = [JSON.stringify(localEmbedding(query)), tenant, k]
      const results = []
      for (const text of plans) results.push((await client.query(text, params)).rows)
      for (const [i, result] of results.entries()) {
        returned[i] += result.length
        if (result.length !== k || JSON.stringify(results[0]) !== JSON.stringify(result)) mismatches[i]++
      }
      verifiedRanks += k
      for (const i of cases % 2 ? [2, 1, 0] : [0, 1, 2]) {
        const text = "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + plans[i]
        const report = (await client.query(text, params)).rows[0]["QUERY PLAN"][0]
        ms[i].push(report["Execution Time"])
        const shape = JSON.stringify(report.Plan)
        for (const match of shape.matchAll(/"(?:Node Type|Sort Method|Index Name)":"([^"]+)"/g)) shapes[i].add(match[1])
      }
      cases++
    }
    console.dir({ cases, verifiedRanks, tableRows, eligibleRows: tableRows / 4, approaches: names.map((name, i) => ({
      name, mismatches: mismatches[i], returned: returned[i], medianMs: ms[i].sort((a, b) => a - b)[Math.ceil(ms[i].length / 2) - 1], operators: [...shapes[i]],
    })) }, { depth: null })
    if (mismatches[0] || mismatches[2]) throw new Error("Exact Top-K changed ranking or coverage")
  } finally {
    await client.query("ROLLBACK")
    await client.end()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
